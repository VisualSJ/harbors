import { layoutStorageKey } from '../../workbench/index.js'
import { useContext, type ReactNode } from 'react'
import { RemotePausedContext, RemoteReconnectContext } from '../../state-connection/index.js'
import type { SessionRecord, WorkspaceInfo } from '@harbor/contracts'
import {
  Badge,
  Banner, RetryNotice,
  BotIcon,
  CopyButton,
  EmptyState,
  FolderIcon,
  ScopeIcon,
  ScopeIconPicker,
  SidebarIcon,
  StatusDot,
  useI18n,
  type StatusDotTone
} from '../../design-system/index.js'
import {
  sharedProtocolClient,
  type ConnectionSnapshot
} from '../../protocol-client/index.js'
import { useRefreshWorkspaceBranch } from '../../state-workspaces/index.js'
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
    <v-button className="hb-btn hb-btn--ghost hb-btn--sm hb-topbar__sidebar-btn"
      size="sm"
      aria-expanded={String(!collapsed)}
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
    </v-button>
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
  readonly paused?: boolean
  readonly showReconnectNotice?: boolean
  readonly syncFailed: boolean
  readonly onRetrySync?: () => void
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
  paused, showReconnectNotice = false,
  syncFailed, onRetrySync,
  terminalError,
  bulkFailure,
  onOpenConnection,
  onReconnect,
  onClearTerminalError,
  onClearBulkFailure
}: ShellBannersProps) {
  const { t } = useI18n()
  const hasSession = Boolean(connectionKey)
  const remotePaused = useContext(RemotePausedContext)
  const resumeRemote = useContext(RemoteReconnectContext)
  const triggerReconnect = () => {
    if (remote) return resumeRemote?.()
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
            <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" onClick={() => window.location.reload()}>
              {t('conn.refresh')}
            </v-button>
          }
        >
          {t('conn.buildMismatch')}
        </Banner>
      )}
      {paused || remotePaused ? <RetryNotice quota={remotePaused === 'quota'} retry={triggerReconnect} /> : !hasSession && conn.compatError ? (
        <Banner
          layout="strip"
          variant="danger"
          action={
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={onOpenConnection}>
              {t('conn.settings')}
            </v-button>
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
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={onOpenConnection}>
                {t('conn.settings')}
              </v-button>
              {!conn.revoked && conn.state !== 'revoked' && (
                <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                  size="sm"
                  onClick={triggerReconnect}
                >
                  {t('conn.reconnect')}
                </v-button>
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
          {(!remote || (resumeRemote && !conn.versionMismatch && !conn.compatError && !conn.lanStopped)) &&
            !conn.revoked && conn.state !== 'revoked' && (
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm"
              size="sm"
              onClick={triggerReconnect}
            >
              {remote ? t('conn.reconnectNow') : t('conn.reconnect')}
            </v-button>
          )}
        </div>
      ) : null}

      {syncFailed && (
        <Banner
          variant="danger"
          layout="strip"
          action={
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
              size="sm"
              onClick={() => {
                if (onRetrySync) onRetrySync()
                else if (remote) sharedProtocolClient.disconnect()
                else triggerReconnect()
              }}
            >
              {t('conn.reconnect')}
            </v-button>
          }
        >
          {t(layoutStorageKey(conn) ? 'layout.syncFailed' : 'layout.invalidIdentity')}
        </Banner>
      )}
      {connectionKey && terminalError && (
        <Banner
          variant="danger"
          layout="strip"
          action={
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={onClearTerminalError}>
              {t('common.dismiss')}
            </v-button>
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
            <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" onClick={onClearBulkFailure}>
              {t('common.dismiss')}
            </v-button>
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
  readonly hostLabel?: string
  readonly sessions?: readonly SessionRecord[]
  readonly hasWorkspaces: boolean
  readonly projectDefaults?: ReactNode
  readonly activeWorkspace?: WorkspaceInfo
  readonly onChangeIcon?: (icon: string | null) => void
  readonly hostOffline?: boolean
  readonly connected: boolean
  readonly hasConnectionKey: boolean


  readonly onOpenProject: () => void
  readonly onCreateBot?: () => void



}

export function WorkspaceEmptyState({
  sidebarToggle,
  hideTitle = false,
  hostLabel,
  sessions = [],
  hasWorkspaces,
  activeWorkspace,
  projectDefaults,
  onChangeIcon,
  hostOffline = false,
  connected,
  hasConnectionKey,
  onOpenProject,
  onCreateBot,
}: WorkspaceEmptyStateProps) {
  useRefreshWorkspaceBranch(connected && hasConnectionKey && !hostOffline ? activeWorkspace : undefined)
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
              <v-button className="hb-btn hb-btn--primary hb-btn--md" size="md" disabled={!connected} onClick={onOpenProject}>
                <FolderIcon size={18} aria-hidden /> {t('welcome.openProject')}
              </v-button>
              {onCreateBot ? (
                <v-button className="hb-btn hb-btn--secondary hb-btn--md"
                  size="md"
                  disabled={!hasConnectionKey || !connected}
                  onClick={onCreateBot}
                >
                  <BotIcon size={18} aria-hidden /> {t('welcome.createBot')}
                </v-button>
              ) : null}
            </div>
          }
        />
      </div>
    </>
  }

  const rows = sessions.filter(s => s.workspaceId === activeWorkspace?.workspaceId && s.management !== 'archived')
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
      {activeWorkspace ? (
        <div className="hb-project-home">
          <article>
            <header>
              <ScopeIcon kind="project" icon={activeWorkspace.icon} seed={title} size={32} />
              <h2>{title}</h2>
              {onChangeIcon && <ScopeIconPicker key={activeWorkspace.workspaceId} kind="project"
                value={activeWorkspace.icon} seed={title} onSelect={onChangeIcon} disabled={hostOffline}
                trigger={<v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" disabled={hostOffline}>{t('project.icon')}</v-button>} />}
            </header>
            <dl>
              {hostLabel && <><dt>{t('botModal.hostLabel')}</dt><dd>{hostLabel}</dd></>}
              <dt>{t('projectModal.folderPathLabel')}</dt>
              <dd>{activeWorkspace.path} <CopyButton size="sm" variant="ghost" text={activeWorkspace.path} /></dd>
              {activeWorkspace.repoPath && activeWorkspace.repoPath !== activeWorkspace.path && <>
                <dt>{t('projectModal.repoPathLabel')}</dt>
                <dd>{activeWorkspace.repoPath} <CopyButton size="sm" variant="ghost" text={activeWorkspace.repoPath} /></dd>
              </>}
              {activeWorkspace.branch && <>
                <dt>{t('project.branch')}</dt><dd>{activeWorkspace.branch}</dd>
                <dt>{t('project.tree')}</dt><dd>{t(activeWorkspace.isMainWorktree ? 'project.main' : 'project.linked')}</dd>
              </>}
            </dl>
            {projectDefaults}
            <h3>{t('project.sessions')}</h3>
            <dl>
              <dt>{t('project.agents')}</dt><dd>{rows.filter(s => s.sessionKind === 'agent').length}</dd>
              <dt>{t('project.terms')}</dt><dd>{rows.filter(s => s.sessionKind === 'terminal').length}</dd>
              <dt>{t('project.active')}</dt><dd>{rows.filter(s => s.activity === 'running').length}</dd>
            </dl>
          </article>
        </div>
      ) : <div className="hb-welcome"><EmptyState title={t('projectEmpty.noSessionTitle')} /></div>}
    </>
  )
}
