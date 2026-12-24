import { useState, type ReactNode } from 'react'
import type { BotRecord, WorkspaceInfo } from '@harbor/contracts'
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  FolderIcon,
  BotIcon,
  PlusIcon,
  ScopeIcon,
  TerminalIcon,
  Popover,
  ServerIcon,
  SidebarIcon,
  StatusDot,
  StatusIcon,
  useI18n
} from '../../design-system/index.js'
import {
  sharedProtocolClient,
  type ConnectionSnapshot,
  type StoredTargetBinding
} from '../../protocol-client/index.js'
import { LanManager } from '../../feature-settings/index.js'
import { connectionTone, HarborMark } from './shell-status.js'

export interface AppTopbarProps {
  readonly collapsed: boolean
  readonly pendingTotal: number
  readonly remote: boolean
  readonly conn: ConnectionSnapshot
  readonly onToggleSidebar: () => void
  readonly onOpenConnection: () => void
  readonly deviceMenu?: ReactNode
}

export function LeftSidebarToggle({
  collapsed, pendingTotal, onToggleSidebar
}: Pick<AppTopbarProps, 'collapsed' | 'pendingTotal' | 'onToggleSidebar'>) {
  const { t } = useI18n()
  return (
    <Button
      size="sm"
      variant="ghost"
      className="hb-topbar__sidebar-btn"
      aria-expanded={!collapsed}
      aria-controls="hb-sidebar"
      aria-label={t(collapsed ? 'layout.expand' : 'layout.collapse')}
      title={t(collapsed ? 'layout.expand' : 'layout.collapse')}
      onClick={onToggleSidebar}
    >
      <SidebarIcon size={18} aria-hidden />
      {collapsed && pendingTotal > 0 && (
        <span title={t('sidebar.attention', { count: pendingTotal })}>
          <Badge variant="warning">{pendingTotal}</Badge>
        </span>
      )}
    </Button>
  )
}

export function SidebarBrand({ collapsed, children }: { collapsed: boolean; children: ReactNode }) {
  return (
    <div className="hb-topbar__brand" data-sidebar-open={!collapsed}>
      <span className="hb-topbar__identity">
        <span className="hb-topbar__logo">
          <HarborMark size={22} />
        </span>
        <span className="hb-topbar__name">Harbors</span>
      </span>
      {children}
    </div>
  )
}

export function ConnectionActions({
  conn, remote, deviceMenu, extraActions, onOpenConnection, onOpenPhone
}: Pick<AppTopbarProps, 'conn' | 'remote' | 'deviceMenu' | 'onOpenConnection'> & { onOpenPhone: () => void; extraActions?: ReactNode }) {
  const { t } = useI18n()
  const connMeta = connectionTone(conn.state, t)
  const isConnected = conn.state === 'connected'
  return (
    <div className="hb-topbar__right">
      {extraActions}
      {isConnected && (remote ? conn.serverInfo?.multiHost : conn.serverInfo?.canManageLan) === true && (
        <LanManager conn={conn} onOpen={onOpenPhone} />
      )}
      {isConnected && deviceMenu ? deviceMenu : (
        <Button
          size="sm"
          variant={isConnected ? 'ghost' : 'secondary'}
          className={isConnected ? 'hb-topbar__icon-btn' : 'hb-topbar__conn-btn'}
          aria-label={connMeta.label}
          title={connMeta.label}
          onClick={onOpenConnection}
        >
          <StatusIcon tone={connMeta.tone} pulse={connMeta.pulse} title={connMeta.label}>
            <ServerIcon size={15} aria-hidden />
          </StatusIcon>
          <span className={isConnected ? "hb-topbar__connected" : undefined}>{connMeta.label}</span>
        </Button>
      )}
    </div>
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
    <Popover
      open={open}
      onOpenChange={setOpen}
      align={compact ? 'start' : 'end'}
      side={compact ? 'right' : 'top'}
      className="hb-node-status"
      trigger={
        <Button
          variant="ghost"
          size="sm"
          className={compact ? 'hb-rail-btn hb-rail-status-btn' : 'hb-topbar__icon-btn'}
          aria-label={`${t('hub.savedHostsTitle')} · ${currentLabel} · ${connMeta.label}`}
          title={`${t('hub.savedHostsTitle')} · ${currentLabel} · ${connMeta.label}`}
        >
          <StatusIcon tone={connMeta.tone} pulse={connMeta.pulse} title={connMeta.label}>
            <ServerIcon size={compact ? 17 : 15} aria-hidden />
          </StatusIcon>
          {!compact && targets.length >= 2 && <span>{targets.length}</span>}
        </Button>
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
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setOpen(false)
                    onSelectHost(target.nodeId)
                  }}
                >
                  {t('hub.connectHost')}
                </Button>
              )}
            </div>
          )
        })}
        <div className="hb-node-connections__actions">
          {targets.length >= 2 && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setOpen(false)
                onSwitchHost()
              }}
            >
              {t('hub.switchHost')}
            </Button>
          )}
          <Button
            size="sm"
            onClick={() => {
              setOpen(false)
              onOpenConnection()
            }}
          >
            {t('prefs.devices')}
          </Button>
        </div>
      </div>
    </Popover>
  )
}

export function BrowserSavedHostsSection({
  targets,
  currentNodeId,
  onSelectHost,
  onSwitchHost,
  onForgetHost
}: {
  readonly targets: readonly StoredTargetBinding[]
  readonly currentNodeId: string | null
  readonly onSelectHost: (nodeId: string) => void
  readonly onSwitchHost: () => void
  readonly onForgetHost: (nodeId: string) => void
}) {
  const { t } = useI18n()
  if (targets.length === 0) return null

  return (
    <section className="hb-pref-form" data-testid="browser-saved-hosts">
      <div className="hb-lan-row">
        <strong>{t('hub.savedHostsTitle')}</strong>
        {targets.length >= 2 && (
          <Button size="sm" variant="secondary" onClick={onSwitchHost}>
            {t('hub.switchHost')}
          </Button>
        )}
      </div>
      {targets.map((target) => {
        const shortId = target.nodeId.slice(0, 12)
        const label = target.name || shortId
        const isCurrent = target.nodeId === currentNodeId
        return (
          <article key={target.nodeId} className="hb-lan-card hb-lan-row">
            <div className="hb-lan-stack">
              <div className="hb-pair__host-title">
                <strong><bdi>{label}</bdi></strong>
                {target.name && <code>{shortId}</code>}
                {isCurrent && <Badge variant="success">{t('hub.currentHostBadge')}</Badge>}
              </div>
              <small>
                {t('hub.lastConnected', {
                  time: new Date(target.lastConnectedAtMs ?? target.pairedAtMs).toLocaleString()
                })}
              </small>
            </div>
            <div className="hb-pair__host-actions">
              {!isCurrent && (
                <Button size="sm" variant="primary" onClick={() => onSelectHost(target.nodeId)}>
                  {t('hub.connectHost')}
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => onForgetHost(target.nodeId)}>
                {t('hub.forgetHost')}
              </Button>
            </div>
          </article>
        )
      })}
    </section>
  )
}

export interface ShellBannersProps {
  readonly remote: boolean
  readonly conn: ConnectionSnapshot
  readonly connectionKey: string
  readonly showReconnectNotice?: boolean
  readonly syncFailed: boolean
  readonly terminalError: string | null
  readonly bulkFailure: number
  readonly onOpenConnection: () => void
  readonly onClearTerminalError: () => void
  readonly onClearBulkFailure: () => void
}

export function ShellBanners({
  remote,
  conn,
  connectionKey,
  showReconnectNotice = false,
  syncFailed,
  terminalError,
  bulkFailure,
  onOpenConnection,
  onClearTerminalError,
  onClearBulkFailure
}: ShellBannersProps) {
  const { t } = useI18n()
  const hasSession = Boolean(connectionKey)

  const connMessage =
    conn.versionMismatch
      ? conn.error
        ? `${t('conn.versionMismatch')} (${t('conn.versionMismatchDetail', { detail: conn.error })})`
        : t('conn.versionMismatch')
      : conn.state === 'revoked'
        ? t('conn.revokedHint')
        : conn.state === 'host_offline'
          ? t('conn.hostOfflineHint')
          : conn.state === 'auth_failed'
            ? t('conn.authFailedHint')
            : conn.state === 'unknown'
              ? t('conn.unknownHint')
              : conn.needsLaunch
                ? t('conn.launch')
                : conn.state === 'connecting' || conn.state === 'authenticating'
                  ? t('conn.connecting')
                  : t(remote ? 'lan.reconnecting' : 'conn.retrying')
  const connBannerVariant =
    conn.state === 'error' || conn.state === 'revoked' || conn.state === 'auth_failed'
      ? 'danger'
      : 'warning'
  const connDotTone =
    conn.state === 'error' || conn.state === 'revoked' || conn.state === 'auth_failed'
      ? 'error'
      : conn.state === 'connecting' || conn.state === 'authenticating'
        ? 'running'
        : conn.state === 'unknown' || conn.state === 'disconnected'
          ? 'muted'
          : 'warning'
  const connPulse = conn.state === 'connecting' || conn.state === 'authenticating' || conn.state === 'reconnecting'

  return (
    <>
      {conn.buildMismatch && (
        <Banner
          layout="strip"
          variant="warning"
          action={
            <Button size="sm" variant="primary" onClick={() => window.location.reload()}>
              {t('conn.refresh')}
            </Button>
          }
        >
          {t('conn.buildMismatch')}
        </Banner>
      )}
      {!hasSession && conn.compatError ? (
        <Banner
          layout="strip"
          variant="danger"
          action={
            <Button size="sm" variant="secondary" onClick={onOpenConnection}>
              {t('conn.settings')}
            </Button>
          }
        >
          {`${t('conn.compatError')} (${conn.compatError.code}/${conn.compatError.layer}/${conn.compatError.upgradeTarget}): ${conn.compatError.message}`}
        </Banner>
      ) : !hasSession && remote && conn.state !== 'connected' ? (
        <Banner layout="strip" variant={connBannerVariant}>
          {connMessage}
        </Banner>
      ) : !hasSession && conn.state !== 'connected' ? (
        <Banner
          layout="strip"
          variant={connBannerVariant}
          action={
            <>
              <Button size="sm" variant="secondary" onClick={onOpenConnection}>
                {t('conn.settings')}
              </Button>
              {conn.state !== 'revoked' && (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => void sharedProtocolClient.connect()}
                >
                  {t('conn.reconnect')}
                </Button>
              )}
            </>
          }
        >
          {connMessage}
        </Banner>
      ) : hasSession && conn.state !== 'connected' && showReconnectNotice ? (
        <div
          className="hb-reconnect-pill"
          role="status"
          aria-live="polite"
          data-testid="reconnect-notice"
        >
          <StatusDot tone={connDotTone} pulse={connPulse} />
          <span>{connMessage}</span>
          {!remote && conn.state !== 'revoked' && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void sharedProtocolClient.connect()}
            >
              {t('conn.reconnect')}
            </Button>
          )}
        </div>
      ) : null}

      {syncFailed && (
        <Banner
          variant="danger"
          layout="strip"
          action={
            <Button
              size="sm"
              onClick={() => {
                if (remote) sharedProtocolClient.disconnect()
                else void sharedProtocolClient.connect()
              }}
            >
              {t('conn.reconnect')}
            </Button>
          }
        >
          {t('layout.syncFailed')}
        </Banner>
      )}
      {connectionKey && terminalError && (
        <Banner
          variant="danger"
          layout="strip"
          action={
            <Button size="sm" onClick={onClearTerminalError}>
              {t('common.dismiss')}
            </Button>
          }
        >
          {terminalError}
        </Banner>
      )}
      {bulkFailure > 0 && (
        <Banner
          variant="danger"
          layout="strip"
          action={
            <Button size="sm" onClick={onClearBulkFailure}>
              {t('common.dismiss')}
            </Button>
          }
        >
          {t('session.actionFailed', { count: bulkFailure })}
        </Banner>
      )}
    </>
  )
}

export interface BotEmptyStateProps {
  readonly bot?: BotRecord
  readonly hostLabel?: string
  readonly leading?: ReactNode
  readonly hideTitle?: boolean
  readonly hasSessions?: boolean
  readonly hostOffline?: boolean
  readonly canCreate?: boolean
  readonly onNewChat: () => void
}

export function BotEmptyState({
  bot,
  hostLabel,
  leading,
  hideTitle = false,
  hasSessions = false,
  hostOffline = false,
  canCreate = false,
  onNewChat
}: BotEmptyStateProps) {
  const { t } = useI18n()
  const title = bot?.name ?? t('sidebar.bots')
  const description = hasSessions
    ? t('session.reopenHint')
    : bot?.purpose?.trim() || t('bot.emptyDesc')
  const showHeaderContent = !hideTitle || Boolean(hostLabel)

  return (
    <>
      <div className="hb-dock-bar" data-focused="true">
        {leading && (
          <>
            <div className="hb-dock-bar__leading">{leading}</div>
            {showHeaderContent ? <span className="hb-dock-bar__divider" aria-hidden="true" /> : null}
          </>
        )}
        {showHeaderContent ? (
          <div className="hb-dock-header" title={hostLabel ? `${title} · ${hostLabel}` : title}>
            {!hideTitle ? <span className="hb-dock-header__title">{title}</span> : null}
            {hostLabel ? <span className="hb-dock-header__meta">{hostLabel}</span> : null}
          </div>
        ) : null}
      </div>
      {hostOffline ? (
        <Banner layout="strip" variant="info">
          {t('nodes.hostOfflineReadonly')}
        </Banner>
      ) : null}
      <div className="hb-welcome">
        <EmptyState
          icon={
            bot ? (
              <ScopeIcon kind="bot" icon={bot.icon} seed={bot.name || bot.botId} size={32} />
            ) : (
              <BotIcon size={32} aria-hidden />
            )
          }
          title={t(hasSessions ? 'session.tabsClosed' : 'projectEmpty.noSessionTitle')}
          description={description}
          actions={
            <div className="hb-welcome__actions">
              <Button size="sm" variant="primary" disabled={!canCreate} onClick={onNewChat}>
                <PlusIcon size={16} aria-hidden /> {t('bot.newChat')}
              </Button>
            </div>
          }
        />
      </div>
    </>
  )
}

export interface WorkspaceEmptyStateProps {
  readonly sidebarToggle?: ReactNode
  readonly hideTitle?: boolean
  readonly hasSessions?: boolean
  readonly hasWorkspaces: boolean
  readonly activeWorkspace?: WorkspaceInfo
  readonly hostOffline?: boolean
  readonly connected: boolean
  readonly hasConnectionKey: boolean
  readonly supportsStructured: boolean
  readonly supportsPty: boolean
  readonly onOpenProject: () => void
  readonly onCreateBot: () => void
  readonly onAddAgent: () => void
  readonly onAddTerminal: () => void
  readonly onImportExternal?: () => void
}

export function WorkspaceEmptyState({
  sidebarToggle,
  hideTitle = false,
  hasSessions,
  hasWorkspaces,
  activeWorkspace,
  hostOffline = false,
  connected,
  hasConnectionKey,
  supportsStructured,
  supportsPty,
  onOpenProject,
  onCreateBot,
  onAddAgent,
  onAddTerminal,
  onImportExternal
}: WorkspaceEmptyStateProps) {
  const { t } = useI18n()

  if (!hasWorkspaces) {
    return (
      <div className="hb-welcome">
        <EmptyState
          icon={<HarborMark size={48} />}
          title={t('welcome.title')}
          description={t('welcome.desc')}
          actions={
            <div className="hb-welcome__actions">
              <Button size="md" variant="primary" disabled={!connected} onClick={onOpenProject}>
                <FolderIcon size={18} aria-hidden /> {t('welcome.openProject')}
              </Button>
              <Button
                size="md"
                variant="secondary"
                disabled={!hasConnectionKey || !supportsStructured}
                onClick={onCreateBot}
              >
                <BotIcon size={18} aria-hidden /> {t('welcome.createBot')}
              </Button>
            </div>
          }
        />
      </div>
    )
  }

  const title = activeWorkspace?.name ?? t('sidebar.sessions')
  const showHeaderContent = !hideTitle || Boolean(activeWorkspace?.path)

  return (
    <>
      <div className="hb-dock-bar" data-focused="true">
        {sidebarToggle && (
          <>
            <div className="hb-dock-bar__leading">{sidebarToggle}</div>
            {showHeaderContent ? <span className="hb-dock-bar__divider" aria-hidden="true" /> : null}
          </>
        )}
        {showHeaderContent ? (
          <div className="hb-dock-header" title={activeWorkspace?.path ?? title}>
            {!hideTitle ? <span className="hb-dock-header__title">{title}</span> : null}
            {activeWorkspace?.path ? (
              <span className="hb-dock-header__meta">{activeWorkspace.path}</span>
            ) : null}
          </div>
        ) : null}
      </div>
      {hostOffline ? (
        <Banner layout="strip" variant="info">
          {t('nodes.hostOfflineReadonly')}
        </Banner>
      ) : null}
      <div className="hb-welcome">
        <EmptyState
          icon={<HarborMark size={48} />}
          title={t(hasSessions ? 'session.tabsClosed' : 'projectEmpty.noSessionTitle')}
          description={hasSessions ? t('session.reopenHint') : t('projectEmpty.noSessionDesc', {
            name: activeWorkspace?.name ?? ''
          })}
          actions={
            <div className="hb-welcome__actions">
              <Button
                size="sm"
                variant="primary"
                disabled={hostOffline || !activeWorkspace || !hasConnectionKey || !supportsStructured}
                onClick={onAddAgent}
              >
                <BotIcon size={18} aria-hidden /> {t('sidebar.addAgent')}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={hostOffline || !activeWorkspace || !hasConnectionKey || !supportsPty}
                onClick={onAddTerminal}
              >
                <TerminalIcon size={18} aria-hidden /> {t('sidebar.addTerm')}
              </Button>
              {onImportExternal ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={hostOffline || !activeWorkspace || !hasConnectionKey || !supportsStructured}
                  onClick={onImportExternal}
                >
                  {t('sidebar.importExternal')}
                </Button>
              ) : null}
            </div>
          }
        />
      </div>
    </>
  )
}
