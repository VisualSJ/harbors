import type { ReactNode } from 'react'
import type { WorkspaceInfo } from '@harbor/contracts'
import {
  Badge,
  Banner,
  BotIcon,
  Button,
  ChatIcon,
  EmptyState,
  FolderIcon,
  ScopeIcon,
  SidebarIcon,
  StatusDot,
  TerminalIcon,
  useI18n,
  type StatusDotTone
} from '../../design-system/index.js'
import {
  sharedProtocolClient,
  type ConnectionSnapshot
} from '../../protocol-client/index.js'
import { HarborMark } from './shell-status.js'

export interface LeftSidebarToggleProps {
  readonly collapsed: boolean
  readonly pendingTotal: number
  readonly onToggleSidebar: () => void
}

export function LeftSidebarToggle({
  collapsed,
  pendingTotal,
  onToggleSidebar
}: LeftSidebarToggleProps) {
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

export interface ShellBannersProps {
  readonly remote: boolean
  readonly conn: ConnectionSnapshot
  readonly connectionKey: string
  readonly showReconnectNotice?: boolean
  readonly syncFailed: boolean
  readonly terminalError: string | null
  readonly bulkFailure: number
  readonly onOpenConnection: () => void
  readonly onReconnect?: () => void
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
  onReconnect,
  onClearTerminalError,
  onClearBulkFailure
}: ShellBannersProps) {
  const { t } = useI18n()
  const hasSession = Boolean(connectionKey)
  const triggerReconnect = () => {
    if (onReconnect) onReconnect()
    else void sharedProtocolClient.connect({ manual: true, reconnecting: hasSession })
  }
  const isFatalConnError = Boolean(
    conn.revoked ||
      conn.authFailed ||
      conn.versionMismatch ||
      conn.compatError ||
      conn.state === 'revoked' ||
      conn.state === 'auth_failed'
  )

  const connMessage =
    conn.versionMismatch
      ? conn.error
        ? `${t('conn.versionMismatch')} (${t('conn.versionMismatchDetail', { detail: conn.error })})`
        : t('conn.versionMismatch')
      : conn.revoked || conn.state === 'revoked'
        ? t('conn.revokedHint')
        : conn.state === 'host_offline'
          ? t('conn.hostOfflineHint')
          : conn.authFailed || conn.state === 'auth_failed'
            ? t('conn.authFailedHint')
            : conn.state === 'unknown'
              ? t('conn.unknownHint')
              : conn.needsLaunch
                ? t('conn.launch')
                : !hasSession && (conn.state === 'connecting' || conn.state === 'authenticating')
                  ? t('conn.connecting')
                  : t(remote ? 'lan.reconnecting' : 'conn.retrying')
  const connBannerVariant = isFatalConnError ? 'danger' : 'warning'
  const connDotTone: StatusDotTone = isFatalConnError
    ? 'error'
    : !hasSession && (conn.state === 'connecting' || conn.state === 'authenticating')
      ? 'running'
      : conn.state === 'unknown'
        ? 'muted'
        : 'warning'
  const connPulse =
    !isFatalConnError &&
    conn.state !== 'host_offline' &&
    conn.state !== 'unknown' &&
    !conn.needsLaunch &&
    !conn.lanStopped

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
              {!conn.revoked && conn.state !== 'revoked' && (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={triggerReconnect}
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
          {!remote && !conn.revoked && conn.state !== 'revoked' && (
            <Button
              size="sm"
              variant="ghost"
              onClick={triggerReconnect}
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
                else triggerReconnect()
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

export interface WorkspaceEmptyStateProps {
  readonly sidebarToggle?: ReactNode
  readonly hideTitle?: boolean
  readonly onResume?: () => void
  readonly hasWorkspaces: boolean
  readonly activeWorkspace?: WorkspaceInfo
  readonly hostOffline?: boolean
  readonly connected: boolean
  readonly hasConnectionKey: boolean
  readonly supportsStructured: boolean
  readonly supportsPty: boolean
  readonly onOpenProject: () => void
  readonly onCreateBot?: () => void
  readonly onAddAgent: () => void
  readonly onAddTerminal: () => void
  readonly onImportExternal?: () => void
}

export function WorkspaceEmptyState({
  sidebarToggle,
  hideTitle = false,
  onResume,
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
    return <>
      {hasConnectionKey && sidebarToggle && (
        <div className="hb-dock-bar" data-focused="true">
          <div className="hb-dock-bar__leading">{sidebarToggle}</div>
        </div>
      )}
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
              {onCreateBot ? (
                <Button
                  size="md"
                  variant="secondary"
                  disabled={!hasConnectionKey || !connected}
                  onClick={onCreateBot}
                >
                  <BotIcon size={18} aria-hidden /> {t('welcome.createBot')}
                </Button>
              ) : null}
            </div>
          }
        />
      </div>
    </>
  }

  const title = activeWorkspace?.name ?? t('sidebar.sessions')
  const showHeaderContent = !hideTitle || Boolean(activeWorkspace?.branch)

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
            {activeWorkspace?.branch ? (
              <span className="hb-dock-header__meta">{activeWorkspace.branch}</span>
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
          icon={<ScopeIcon kind="project" icon={activeWorkspace?.icon} seed={title} size={36} />}
          title={title}
          description={activeWorkspace
            ? activeWorkspace.path
            : t('projectEmpty.noSessionTitle')}
          actions={
            <div className="hb-welcome__actions">
              <Button
                size="sm"
                variant="primary"
                disabled={
                  hostOffline || !activeWorkspace || !hasConnectionKey || !supportsStructured
                }
                onClick={onAddAgent}
              >
                <ChatIcon size={18} aria-hidden /> {t('sidebar.addAgent')}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={hostOffline || !activeWorkspace || !hasConnectionKey || !supportsPty}
                onClick={onAddTerminal}
              >
                <TerminalIcon size={18} aria-hidden /> {t('sidebar.addTerm')}
              </Button>
              {onResume && (
                <Button size="sm" disabled={hostOffline} onClick={onResume}>
                  {t('session.resumeRecent')}
                </Button>
              )}
              {onImportExternal ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={
                    hostOffline || !activeWorkspace || !hasConnectionKey || !supportsStructured
                  }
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
