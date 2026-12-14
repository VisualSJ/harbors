import { lazy, Suspense, useState } from 'react'
import type { WorkspaceInfo } from '@harbor/contracts'
import {
  Modal,
  Badge,
  Banner,
  Button,
  EmptyState,
  FolderIcon,
  BotIcon,
  TerminalIcon,
  Panel,
  ServerIcon,
  SidebarIcon,
  StatusDot,
  useI18n
} from '../../design-system/index.js'
import { sharedProtocolClient, type ConnectionSnapshot } from '../../protocol-client/index.js'
import { LanManager } from '../../feature-settings/index.js'
import { connectionTone, HarborMark } from './shell-status.js'

export interface AppTopbarProps {
  readonly collapsed: boolean
  readonly pendingTotal: number
  readonly remote: boolean
  readonly conn: ConnectionSnapshot
  readonly onToggleSidebar: () => void
  readonly onOpenLan: () => void
  readonly onOpenConnection: () => void
}

export function SidebarBrand({
  collapsed, pendingTotal, onToggleSidebar
}: Pick<AppTopbarProps, 'collapsed' | 'pendingTotal' | 'onToggleSidebar'>) {
  const { t } = useI18n()
  return (
    <div className="hb-topbar__brand" data-sidebar-open={!collapsed}>
      <span className="hb-topbar__identity">
        <span className="hb-topbar__logo">
          <HarborMark size={22} />
        </span>
        <span className="hb-topbar__name">Harbors</span>
      </span>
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
          <span title={t('history.pendingCount', { count: pendingTotal })}>
            <Badge variant="warning">{pendingTotal}</Badge>
          </span>
        )}
      </Button>
    </div>
  )
}

const NodePanel = lazy(() => import('./Nodes.js'))

function Nodes() {
  const [open, setOpen] = useState(false)
  return <>
    <Button size="sm" variant="ghost" title="节点互联" onClick={() => setOpen(true)}>节点</Button>
    {open && <Modal open size="lg" onClose={() => setOpen(false)} title="节点互联"
      subtitle="前端只连接本机。任务和会话在所属节点运行。">
      <Suspense fallback="正在加载…"><NodePanel /></Suspense>
    </Modal>}
  </>
}

export function ConnectionActions({
  conn, remote, onOpenLan, onOpenConnection
}: Pick<AppTopbarProps, 'conn' | 'remote' | 'onOpenLan' | 'onOpenConnection'>) {
  const { t } = useI18n()
  const connMeta = connectionTone(conn.state, t)
  const isConnected = conn.state === 'connected'
  return (
    <div className="hb-topbar__right">
      {!remote && isConnected && conn.serverInfo?.canManageLan === true && (
        <><Nodes /><LanManager onOpen={onOpenLan} /></>
      )}
      {remote ? (
        <span
          className="hb-topbar__status hb-topbar__icon-status"
          role="status"
          aria-label={connMeta.label}
          title={connMeta.label}
        >
          <span className="hb-topbar__icon-wrap">
            <ServerIcon size={15} aria-hidden />
            <StatusDot
              className="hb-topbar__icon-dot"
              tone={connMeta.tone}
              pulse={connMeta.pulse}
              title={connMeta.label}
            />
          </span>
          <span className={isConnected ? "hb-topbar__connected" : undefined}>{connMeta.label}</span>
        </span>
      ) : (
        <Button
          size="sm"
          variant={isConnected ? 'ghost' : 'secondary'}
          className={isConnected ? 'hb-topbar__icon-btn' : 'hb-topbar__conn-btn'}
          aria-label={connMeta.label}
          title={connMeta.label}
          onClick={onOpenConnection}
        >
          <span className="hb-topbar__icon-wrap">
            <ServerIcon size={15} aria-hidden />
            <StatusDot
              className="hb-topbar__icon-dot"
              tone={connMeta.tone}
              pulse={connMeta.pulse}
              title={connMeta.label}
            />
          </span>
          <span className={isConnected ? "hb-topbar__connected" : undefined}>{connMeta.label}</span>
        </Button>
      )}
    </div>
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

  return (
    <Panel
      title={activeWorkspace?.name ?? t('sidebar.sessions')}
      subtitle={activeWorkspace?.path}
    >
      <div className="hb-welcome">
        <EmptyState
          icon={<HarborMark size={48} />}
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
                <BotIcon size={18} aria-hidden /> {t('sidebar.addAgent')}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={!activeWorkspace || !hasConnectionKey || !supportsPty}
                onClick={onAddTerminal}
              >
                <TerminalIcon size={18} aria-hidden /> {t('sidebar.addTerm')}
              </Button>
            </div>
          }
        />
      </div>
    </Panel>
  )
}
