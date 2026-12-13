import type { WorkspaceInfo } from '@harbor/contracts'
import type { ReactNode } from 'react'
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  Panel,
  SidebarIcon,
  StatusDot,
  useI18n,
  type StatusDotTone
} from '../../design-system/index.js'
import { sharedProtocolClient, type ConnectionSnapshot } from '../../protocol-client/index.js'
import { LanManager } from './LanManager.js'
import { connectionTone, HarborMark } from './shell-status.js'

export interface MobileHeaderDot {
  readonly tone: StatusDotTone
  readonly pulse: boolean
  readonly label: string
}

export interface AppTopbarProps {
  readonly collapsed: boolean
  readonly pendingTotal: number
  readonly remote: boolean
  readonly conn: ConnectionSnapshot
  readonly mobileTitle?: string
  readonly mobileSubtitle?: string
  readonly mobileDot?: MobileHeaderDot
  readonly mobileActions?: ReactNode
  readonly onToggleSidebar: () => void
  readonly onOpenConnection: () => void
}

export function AppTopbar({
  collapsed,
  pendingTotal,
  remote,
  conn,
  mobileTitle,
  mobileSubtitle,
  mobileDot,
  mobileActions,
  onToggleSidebar,
  onOpenConnection
}: AppTopbarProps) {
  const { t } = useI18n()
  const connMeta = connectionTone(conn.state, t)

  return (
    <header className="hb-topbar">
      <div className="hb-topbar__brand">
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={!collapsed}
          aria-controls="hb-sidebar"
          aria-label={t(collapsed ? 'layout.expand' : 'layout.collapse')}
          onClick={onToggleSidebar}
        >
          <SidebarIcon size={16} aria-hidden />
          {collapsed && pendingTotal > 0 && (
            <span title={t('history.pendingCount', { count: pendingTotal })}>
              <Badge variant="warning">{pendingTotal}</Badge>
            </span>
          )}
        </Button>
        <span className="hb-topbar__logo">
          <HarborMark />
        </span>
        <span className="hb-topbar__name">Harbors</span>
        {mobileTitle && (
          <div className="hb-topbar__mobile-title">
            {mobileDot && (
              <StatusDot tone={mobileDot.tone} pulse={mobileDot.pulse} title={mobileDot.label} />
            )}
            <div className="hb-topbar__mobile-text">
              <span className="hb-topbar__mobile-name">{mobileTitle}</span>
              {mobileSubtitle && (
                <span className="hb-topbar__mobile-sub">{mobileSubtitle}</span>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="hb-topbar__right">
        {mobileActions && <div className="hb-topbar__mobile-actions">{mobileActions}</div>}
        {!remote && conn.state === 'connected' && conn.serverInfo?.canManageLan === true && (
          <LanManager />
        )}
        {remote ? (
          <span className="hb-topbar__status" role="status" aria-label={connMeta.label}>
            <StatusDot tone={connMeta.tone} pulse={connMeta.pulse} title={connMeta.label} />
            <span className="hb-topbar__status-label">{connMeta.label}</span>
          </span>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            className="hb-topbar__conn-btn"
            aria-label={connMeta.label}
            onClick={onOpenConnection}
          >
            <StatusDot tone={connMeta.tone} pulse={connMeta.pulse} title={connMeta.label} />
            <span className="hb-topbar__status-label">{connMeta.label}</span>
          </Button>
        )}
      </div>
    </header>
  )
}

export interface ShellBannersProps {
  readonly remote: boolean
  readonly conn: ConnectionSnapshot
  readonly connectionKey: string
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
  syncFailed,
  terminalError,
  bulkFailure,
  onOpenConnection,
  onClearTerminalError,
  onClearBulkFailure
}: ShellBannersProps) {
  const { t } = useI18n()

  return (
    <>
      {remote && conn.state !== 'connected' ? (
        <Banner layout="strip" variant="warning">
          {t('lan.reconnecting')}
        </Banner>
      ) : conn.state !== 'connected' ? (
        <Banner
          layout="strip"
          variant={conn.state === 'error' ? 'danger' : 'warning'}
          action={
            <>
              <Button size="sm" variant="secondary" onClick={onOpenConnection}>
                {t('conn.settings')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => void sharedProtocolClient.connect()}
              >
                {t('conn.reconnect')}
              </Button>
            </>
          }
        >
          {conn.error
            ? t('conn.bannerError', { error: conn.error })
            : t('conn.bannerDisconnected', { wsUrl: conn.wsUrl })}
        </Banner>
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
          {t('session.archiveFailed', { count: bulkFailure })}
        </Banner>
      )}
    </>
  )
}

export interface WorkspaceEmptyStateProps {
  readonly hasWorkspaces: boolean
  readonly activeWorkspace?: WorkspaceInfo
  readonly connected: boolean
  readonly hasConnectionKey: boolean
  readonly supportsStructured: boolean
  readonly supportsPty: boolean
  readonly onOpenProject: () => void
  readonly onCreateBot: () => void
  readonly onAddAgent: () => void
  readonly onAddTerminal: () => void
}

export function WorkspaceEmptyState({
  hasWorkspaces,
  activeWorkspace,
  connected,
  hasConnectionKey,
  supportsStructured,
  supportsPty,
  onOpenProject,
  onCreateBot,
  onAddAgent,
  onAddTerminal
}: WorkspaceEmptyStateProps) {
  const { t } = useI18n()

  if (!hasWorkspaces) {
    return (
      <div className="hb-welcome">
        <EmptyState
          icon={<HarborMark />}
          title={t('welcome.title')}
          description={t('welcome.desc')}
          actions={
            <div className="hb-welcome__actions">
              <Button size="md" variant="primary" disabled={!connected} onClick={onOpenProject}>
                {t('welcome.openProject')}
              </Button>
              <Button
                size="md"
                variant="secondary"
                disabled={!hasConnectionKey || !supportsStructured}
                onClick={onCreateBot}
              >
                {t('welcome.createBot')}
              </Button>
            </div>
          }
        />
      </div>
    )
  }

  return (
    <Panel
      title={activeWorkspace?.name ?? t('sidebar.sessions')}
      subtitle={activeWorkspace?.path}
    >
      <div className="hb-welcome">
        <EmptyState
          icon={<HarborMark />}
          title={t('projectEmpty.noSessionTitle')}
          description={t('projectEmpty.noSessionDesc', {
            name: activeWorkspace?.name ?? ''
          })}
          actions={
            <div className="hb-welcome__actions">
              <Button
                size="sm"
                variant="primary"
                disabled={!activeWorkspace || !hasConnectionKey || !supportsStructured}
                onClick={onAddAgent}
              >
                {t('sidebar.addAgent')}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={!activeWorkspace || !hasConnectionKey || !supportsPty}
                onClick={onAddTerminal}
              >
                {t('sidebar.addTerm')}
              </Button>
            </div>
          }
        />
      </div>
    </Panel>
  )
}
