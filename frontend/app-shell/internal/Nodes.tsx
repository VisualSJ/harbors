import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { INVITE_TTL_MS, parsePairUrl, type NodeGrant, type NodeInviteResult, type NodeStatus } from '@harbor/contracts'
import {
  Badge,
  Banner,
  Button,
  ConfirmDialog,
  CopyButton,
  Disclosure,
  Input,
  useT,
  type TranslatorFn,
  t as translate,
  Select,
  HomeIcon,
  ServerIcon,
  PlusIcon,
  SettingsIcon,
  ChevronRightIcon,
  StatusDot
} from '../../design-system/index.js'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'
import './nodes.css'

type Peer = NodeStatus['peers'][number]
export function connected(p: Peer) {
  const isOnline = p.linkState ? p.linkState === 'connected' : p.online
  return isOnline && !p.paused && p.supportsControl && p.workbench === true
}
export function isPeerReadOnly(p: Peer) {
  return p.peerGrant === 'read'
}
export function connectionLabel(p: Peer, t: TranslatorFn) {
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
function connectionHint(p: Peer, t: TranslatorFn) {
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
export const short = (id: string) => id.slice(0, 12)
export const message = (e: unknown) => (e instanceof Error ? e.message : translate('nodes.failure'))

async function rpc<T>(method: string, params?: unknown) {
  const result = await client.call<T>(method, params)
  if (!result.ok) throw Error(result.error.message)
  return result.value
}

export const nodesPlugin = {
  id: 'harbor.nodes',
  label: 'nodes.title',
  required: true,
  localOnly: true,
  panels: []
} as const

function defaultKey(id: string) {
  return 'harbor.defaultHost.' + id
}

export function useNodes(connection: string, reconnectEpoch = 0) {
  const [status, setStatus] = useState<NodeStatus>()
  const [error, setError] = useState('')
  const [refresh, reload] = useState(0)
  useEffect(() => {
    setStatus(undefined)
    setError('')
  }, [connection])
  useEffect(() => {
    if (!connection) return
    let disposed = false
    let dirty = true
    let running = false
    async function update() {
      if (running) return
      running = true
      dirty = false
      try {
        const next = await rpc<NodeStatus>('node.status')
        if (!disposed) {
          setStatus(next)
          setError('')
        }
      } catch (e) {
        if (!disposed) {
          // Do not keep serving stale "N online" counts when node.status fails.
          setStatus(undefined)
          setError(message(e))
        }
      } finally {
        running = false
      }
    }
    void update()
    const off = client.onServerEvent((e) => {
      if (e.kind === 'hub') dirty = true
      if (e.kind === 'node' && (!e.payload.topic || e.payload.topic === 'catalog')) dirty = true
    })
    let ticks = 0
    const timer = setInterval(() => {
      if (dirty || ++ticks >= 60) {
        ticks = 0
        void update()
      }
    }, 500)
    return () => {
      disposed = true
      off()
      clearInterval(timer)
    }
  }, [connection, refresh, reconnectEpoch])
  return {
    status: connection && !error ? status : undefined,
    error,
    linkState: !connection ? ('disabled' as const) : error || status?.linkState === 'unknown' ? ('unknown' as const) : (status?.linkState ?? 'unknown'),
    preferred: status?.enabled
      ? (status.defaultHost ?? localStorage.getItem(defaultKey(status.nodeId)) ?? '')
      : '',
    changed: (next: NodeStatus) => {
      setStatus(next)
      setError('')
      reload((n) => n + 1)
    }
  }
}

type Nodes = ReturnType<typeof useNodes>
export const NodesContext = createContext<Nodes | null>(null)

type NodeInviteState = {
  readonly url: string
  readonly expiresAtMs: number
  readonly serverTimeMs?: number
  readonly ttlMs?: number
}

const NODE_INVITE_REFRESH_THRESHOLD_MS = 15_000

function formatNodeInviteCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}:${String(secs).padStart(2, '0')}`
}

function isNodeInviteResult(value: unknown): value is NodeInviteResult {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as NodeInviteResult).url === 'string' &&
      typeof (value as NodeInviteResult).expiresAtMs === 'number'
  )
}

export function NodePanel() {
  const t = useT()
  const { status, changed, error: loadError, preferred: defaultHost } = useContext(NodesContext)!
  const [error, setError] = useState('')
  const [peerName, setPeerName] = useState('')
  const [name, setName] = useState<string>()
  const [confirmRemoval, setConfirmRemoval] = useState(false)
  const [confirmSyncPeer, setConfirmSyncPeer] = useState<{
    nodeId: string
    name: string
    localTaskCount: number
  } | null>(null)
  const [confirmAuthorizePeer, setConfirmAuthorizePeer] = useState<{
    nodeId: string
    name: string
    grant: NodeGrant
    taskRead: boolean
    taskWrite: boolean
    taskExecute: boolean
    syncTasks: boolean
  } | null>(null)
  const [draftGrant, setDraftGrant] = useState<NodeGrant>('read')
  const [draftTaskRead, setDraftTaskRead] = useState(false)
  const [draftTaskWrite, setDraftTaskWrite] = useState(false)
  const [draftTaskExecute, setDraftTaskExecute] = useState(false)
  const [draftSyncTasks, setDraftSyncTasks] = useState(false)
  const [busy, setBusy] = useState(false)
  const [selected, select] = useState('')
  const [page, setPage] = useState<'home' | 'add' | 'invite' | 'settings'>('home')
  const [host, setHost] = useState<string>()
  const [invite, setInvite] = useState<NodeInviteState | null>(null)
  const [inviteDeadlineMs, setInviteDeadlineMs] = useState<number | undefined>()
  const [inviteNowMs, setInviteNowMs] = useState(() => Date.now())
  const [refreshCopyState, setRefreshCopyState] = useState<'idle' | 'working' | 'copied' | 'failed'>('idle')
  const copyFeedbackTimer = useRef<number | null>(null)
  const [link, setLink] = useState('')
  const [invitedFrom, setInvitedFrom] = useState<string[]>([])
  const [nearby, setNearby] = useState('')

  useEffect(() => {
    if (!invite) {
      setInviteDeadlineMs(undefined)
      return
    }
    const current = Date.now()
    setInviteNowMs(current)
    const remaining = Math.max(0, invite.expiresAtMs - (invite.serverTimeMs ?? current))
    setInviteDeadlineMs(current + remaining)
  }, [invite])

  useEffect(() => {
    if (inviteDeadlineMs === undefined) return
    const timer = window.setInterval(() => setInviteNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [inviteDeadlineMs])

  useEffect(() => {
    return () => {
      if (copyFeedbackTimer.current !== null) window.clearTimeout(copyFeedbackTimer.current)
    }
  }, [])

  function openDevice(peer: Peer) {
    setPage('home')
    setError('')
    setInvite(null)
    select(peer.nodeId)
    setPeerName(peer.name ?? peer.alias ?? '')
    setDraftGrant(peer.grant ?? (peer.allowWorkbench ? 'write' : 'none'))
    setDraftTaskRead(peer.taskRead === true)
    setDraftTaskWrite(peer.taskWrite === true)
    setDraftTaskExecute(peer.taskExecute === true)
    setDraftSyncTasks(peer.syncTasks === true)
    setConfirmRemoval(false)
  }
  function home() {
    select('')
    setPage('home')
    setError('')
  }

  useEffect(() => {
    if (page !== 'invite' || !invite) return
    const incoming = status?.peers.find((p) => p.online && !invitedFrom.includes(p.nodeId))
    if (incoming) openDevice(incoming)
  }, [status, page, invite, invitedFrom])

  async function renamePeer(device: Peer) {
    setBusy(true)
    setError('')
    try {
      const result = await client.callHost(device.nodeId, 'device.rename', { name: peerName.trim() })
      if (!result.ok) throw Error(result.error.message)
      changed(await rpc<NodeStatus>('node.status'))
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }

  async function manage(action: string, fields = {}): Promise<NodeInviteState | undefined> {
    setBusy(true)
    setError('')
    try {
      const value = await rpc<NodeStatus | NodeInviteResult | string>('node.manage', { action, ...fields })
      if (typeof value === 'string') {
        const now = Date.now()
        const nextInvite: NodeInviteState = {
          url: value,
          expiresAtMs: now + INVITE_TTL_MS,
          serverTimeMs: now,
          ttlMs: INVITE_TTL_MS
        }
        setInvitedFrom(status?.peers.map((p) => p.nodeId) ?? [])
        setInvite(nextInvite)
        return nextInvite
      }
      if (isNodeInviteResult(value)) {
        const nextInvite: NodeInviteState = {
          url: value.url,
          expiresAtMs: value.expiresAtMs,
          serverTimeMs: value.serverTimeMs,
          ttlMs: value.ttlMs
        }
        setInvitedFrom(status?.peers.map((p) => p.nodeId) ?? [])
        setInvite(nextInvite)
        return nextInvite
      }
      if (action === 'revoke' && defaultHost === selected) {
        localStorage.removeItem(defaultKey(value.nodeId))
      }
      if (action === 'rename') setName(undefined)
      changed(value)
      if (action === 'pair' || action === 'requestPeer') {
        const parsedLink = link.trim() ? parsePairUrl(link.trim()) : null
        const targetId =
          parsedLink && parsedLink.ok
            ? parsedLink.value.nodeId
            : (fields as { nodeId?: string }).nodeId
        setLink('')
        setNearby('')
        const peer = targetId ? value.peers.find((p) => p.nodeId === targetId) : undefined
        if (peer) openDevice(peer)
        else home()
      }
      if (action === 'revoke') home()
      if (!value.discovery) setNearby('')
      if (!value.enabled) setInvite(null)
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
    return undefined
  }

  if (!status) return <p>{loadError || error || t('nodes.loading')}</p>
  if (status.pairingVersion !== 2 && status.pairingVersion !== 3) return <p>{t('nodes.version')}</p>
  const { enabled, peers, nodeId, hosts, discovery, discoverable = [] } = status
  const device = peers.find((p) => p.nodeId === selected)

  return (
    <div className="hb-nodes">
      {(error || loadError) && <Banner variant="danger">{error || loadError}</Banner>}
      {status.securityPersistenceDegraded && (
        <Banner variant="danger" data-testid="nodes-persistence-degraded-banner">
          {status.securityPersistenceWarning || t('hub.persistenceDegradedDesc')}
        </Banner>
      )}

      {!device && page === 'home' && (
        <div className="hb-nodes-row">
          <span>{t('nodes.localName')}</span>
          <Input
            aria-label={t('nodes.localName')}
            maxLength={48}
            value={name ?? status.name ?? ''}
            onChange={(e) => setName(e.target.value)}
          />
          <Button
            size="sm"
            disabled={busy || !name?.trim() || name.trim() === status.name}
            onClick={() => void manage('rename', { name })}
          >
            {t('nodes.saveName')}
          </Button>
        </div>
      )}

      {(device || page !== 'home') && (
        <div className="hb-nodes-row">
          <Button variant="ghost" size="sm" onClick={home}>
            {t('nodes.back')}
          </Button>
          <strong>
            {device
              ? device.nodeId === nodeId
                ? t('nodes.local')
                : device.name || device.alias || t('nodes.remote')
              : { home: '', add: t('nodes.add'), invite: t('nodes.invite'), settings: t('nodes.settings') }[page]}
          </strong>
        </div>
      )}

      {page === 'home' && !device && (
        <>
          <div className="hb-nodes-row">
            <Button size="sm" variant="primary" onClick={() => setPage('add')}>
              <PlusIcon size={15} />
              {t('nodes.add')}
            </Button>
            {enabled ? (
              <Button size="sm" onClick={() => setPage('invite')}>
                {t('nodes.invite')}
              </Button>
            ) : (
              <Button size="sm" disabled={busy} onClick={() => void manage('enable')}>
                {t('hub.lanEnable')}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setPage('settings')}>
              <SettingsIcon size={15} />
              {t('nodes.settings')}
            </Button>
          </div>

          <div className="hb-nodes-row hb-nodes-heading">
            <strong>
              {t('nodes.myDevices')} {peers.length + 1}
            </strong>
            <span>{enabled ? t('nodes.enabled') : t('hub.lanOff')}</span>
          </div>

          <div className="hb-node-device">
            <HomeIcon size={20} />
            <span className="hb-node-info">
              <strong>{t('nodes.local')}</strong>
              {status.name} · {short(nodeId)}
            </span>
            <StatusDot tone="running" />
            {t('nodes.online')}
          </div>

          {peers.map((p) => (
            <button className="hb-node-device" key={p.nodeId} onClick={() => openDevice(p)}>
              <ServerIcon size={20} />
              <span className="hb-node-info">
                <strong>{p.name || p.alias || t('nodes.remote')}</strong>
                {connectionHint(p, t)}
              </span>
              {p.online && (p.candidateHubCount ?? 0) > 1 && (
                <Badge variant="neutral">{t('hub.backupRoutes', { count: p.candidateHubCount ?? 0 })}</Badge>
              )}
              {isPeerReadOnly(p) && (
                <Badge variant="neutral" data-testid="peer-readonly-badge">
                  {t('nodes.readonlyBadge')}
                </Badge>
              )}
              <StatusDot
                tone={
                  p.linkState === 'auth_failed'
                    ? 'error'
                    : p.linkState === 'pending_sas' || p.linkState === 'handshaking'
                      ? 'warning'
                      : connected(p) || (p.online && p.supportsControl && p.allowWorkbench)
                        ? 'running'
                        : 'muted'
                }
              />
              {connectionLabel(p, t)}
              <ChevronRightIcon size={16} />
            </button>
          ))}

          {status.outgoingPairings && status.outgoingPairings.length > 0 && (
            <section className="hb-nodes-settings" aria-live="polite" data-testid="outgoing-pairings">
              <strong>{t('hub.outgoingSasTitle')}</strong>
              <p>{t('hub.outgoingSasHint')}</p>
              {status.outgoingPairings.map((op) => (
                <div key={`${op.hubId}:${op.targetNodeId}`} className="hb-nodes-row">
                  <ServerIcon size={16} />
                  <span>
                    {short(op.targetNodeId)}
                    {op.hubName ? ` · ${t('hub.viaRoute', { hub: op.hubName })}` : ''}
                  </span>
                  <strong className="hb-lan-code" data-testid="outgoing-sas-code">
                    {op.sasCode}
                  </strong>
                </div>
              ))}
            </section>
          )}

          {discoverable.length > 0 && (
            <section className="hb-nodes-settings" data-testid="discoverable-hosts">
              <strong>{t('hub.discoverableHosts')}</strong>
              {discoverable.map((cand) => (
                <div key={cand.nodeId} className="hb-nodes-row">
                  <ServerIcon size={16} />
                  <span>
                    <strong>{cand.name || short(cand.nodeId)}</strong> · {short(cand.nodeId)} ·{' '}
                    {t('hub.viaRoute', { hub: cand.hubName })}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      void manage('requestPeer', { nodeId: cand.nodeId, hubId: cand.hubId })
                    }
                  >
                    {t('hub.requestPeer')}
                  </Button>
                </div>
              ))}
            </section>
          )}

          {peers.length > 0 && (
            <div className="hb-nodes-row">
              <span>{t('nodes.defaultHost')}</span>
              <Select
                ariaLabel={t('nodes.defaultHost')}
                value={defaultHost || 'local'}
                disabled={busy}
                options={[
                  { value: 'local', label: status.name || t('nodes.local') },
                  ...peers
                    .filter(connected)
                    .map((p) => ({ value: p.nodeId, label: p.name || p.alias || t('nodes.remote') })),
                  ...(defaultHost && !peers.some((p) => p.nodeId === defaultHost && connected(p))
                    ? [
                        {
                          value: defaultHost,
                          label:
                            (peers.find((p) => p.nodeId === defaultHost)?.name ?? t('nodes.original')) +
                            ' · ' +
                            t('nodes.offline'),
                          disabled: true
                        }
                      ]
                    : [])
                ]}
                onValueChange={(id) => void manage('defaultHost', { nodeId: id === 'local' ? '' : id })}
              />
              <span>{t('nodes.defaultHint')}</span>
            </div>
          )}
        </>
      )}

      {device && (
        <>
          {connected(device) && (
            <div className="hb-nodes-row">
              <span>{t('nodes.deviceName')}</span>
              <Input
                aria-label={t('nodes.deviceName')}
                maxLength={48}
                disabled={isPeerReadOnly(device)}
                value={peerName}
                onChange={(e) => setPeerName(e.target.value)}
              />
              <Button
                size="sm"
                onClick={() => void renamePeer(device)}
                disabled={busy || isPeerReadOnly(device) || !peerName.trim() || peerName.trim() === device.name}
              >
                {t('nodes.saveName')}
              </Button>
              {isPeerReadOnly(device) ? (
                <Badge variant="neutral" data-testid="peer-readonly-badge">
                  {t('nodes.readonlyBadge')}
                </Badge>
              ) : (
                <small>{t('nodes.renameHint')}</small>
              )}
            </div>
          )}
          {connected(device) && isPeerReadOnly(device) && (
            <Banner variant="info">{t('nodes.readonlyHint')}</Banner>
          )}
          <Disclosure summary={t('nodes.connectionInfo')}>
            <p>
              {t('nodes.deviceId')}　{device.nodeId}
            </p>
            {device.activeHubName && (
              <p>
                {device.rttMs !== undefined
                  ? t('hub.viaRouteRtt', { hub: device.activeHubName, rtt: device.rttMs })
                  : t('hub.viaRoute', { hub: device.activeHubName })}
                {(device.candidateHubCount ?? 0) > 1
                  ? ` (${t('hub.backupRoutes', { count: device.candidateHubCount ?? 0 })})`
                  : ''}
              </p>
            )}
          </Disclosure>
          <section className="hb-nodes-settings">
            <strong>{connectionLabel(device, t)}</strong>
            <p>{connectionHint(device, t)}</p>
            {!connected(device) && device.online && device.supportsControl && (
              <p>
                {t('nodes.localId')}　{short(nodeId)}　{t('nodes.verifyId')}
              </p>
            )}
          </section>
          {(device.allowWorkbench || (device.online && device.supportsControl)) && (
            <section className="hb-nodes-settings" data-testid="peer-grant-section">
              <strong>
                {device.allowWorkbench
                  ? device.grant === 'read'
                    ? t('nodes.grantRead')
                    : t('nodes.allowed')
                  : device.address || connected(device)
                    ? t('nodes.reverse')
                    : t('nodes.request')}
              </strong>
              <p>{t('nodes.trustHint')}</p>
              <p>
                {t('nodes.verifyPeer')}　<strong>{short(device.nodeId)}</strong>
              </p>
              <div className="hb-nodes-row">
                <span>{t('nodes.grantLabel')}</span>
                <Select
                  ariaLabel={t('nodes.grantLabel')}
                  value={draftGrant}
                  disabled={busy}
                  options={[
                    { value: 'none', label: t('nodes.grantNone') },
                    { value: 'read', label: t('nodes.grantRead') },
                    { value: 'write', label: t('nodes.grantWrite') }
                  ]}
                  onValueChange={(next) => {
                    const g = next as NodeGrant
                    setDraftGrant(g)
                    if (g !== 'write') {
                      setDraftTaskWrite(false)
                      setDraftTaskExecute(false)
                      setDraftSyncTasks(false)
                    }
                    if (g === 'none') {
                      setDraftTaskRead(false)
                    }
                  }}
                />
              </div>
              {draftGrant !== 'none' && (
                <div className="hb-nodes-row" role="group" aria-label={t('nodes.taskPermissions')}>
                  <label>
                    <input
                      type="checkbox"
                      checked={draftTaskRead}
                      disabled={busy}
                      onChange={(e) => setDraftTaskRead(e.target.checked)}
                    />{' '}
                    {t('nodes.taskRead')}
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={draftGrant === 'write' && draftTaskWrite}
                      disabled={busy || draftGrant !== 'write'}
                      onChange={(e) => setDraftTaskWrite(e.target.checked)}
                    />{' '}
                    {t('nodes.taskWrite')}
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={draftGrant === 'write' && draftTaskExecute}
                      disabled={busy || draftGrant !== 'write'}
                      onChange={(e) => setDraftTaskExecute(e.target.checked)}
                    />{' '}
                    {t('nodes.taskExecute')}
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={draftGrant === 'write' && draftSyncTasks}
                      disabled={busy || draftGrant !== 'write'}
                      onChange={(e) => setDraftSyncTasks(e.target.checked)}
                    />{' '}
                    {t('nodes.taskSyncToggle')}
                  </label>
                </div>
              )}
              <div className="hb-nodes-row">
                <Button
                  variant={draftGrant === 'none' ? 'secondary' : 'primary'}
                  size="sm"
                  disabled={busy}
                  data-testid="peer-apply-grant-btn"
                  onClick={() => {
                    const next = {
                      nodeId: device.nodeId,
                      name: device.name || device.alias || short(device.nodeId),
                      grant: draftGrant,
                      taskRead: draftGrant !== 'none' && draftTaskRead,
                      taskWrite: draftGrant === 'write' && draftTaskWrite,
                      taskExecute: draftGrant === 'write' && draftTaskExecute,
                      syncTasks: draftGrant === 'write' && draftSyncTasks
                    }
                    const needsConfirm =
                      (next.grant === 'write' && device.grant !== 'write') ||
                      (next.taskExecute && !device.taskExecute) ||
                      (next.syncTasks && !device.syncTasks)
                    if (needsConfirm) {
                      setConfirmAuthorizePeer(next)
                    } else if (next.grant === 'none') {
                      void manage('deauthorize', { nodeId: next.nodeId })
                    } else {
                      void manage('authorize', {
                        nodeId: next.nodeId,
                        grant: next.grant,
                        taskRead: next.taskRead,
                        taskWrite: next.taskWrite,
                        taskExecute: next.taskExecute,
                        syncTasks: next.syncTasks
                      })
                    }
                  }}
                >
                  {t('nodes.applyGrant')}
                </Button>
                {device.allowWorkbench && (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => void manage('deauthorize', { nodeId: device.nodeId })}
                  >
                    {t('nodes.revoke')}
                  </Button>
                )}
              </div>
            </section>
          )}
          {device.allowWorkbench && device.grant === 'write' && (
            <section className="hb-nodes-settings">
              <strong>{t('nodes.syncTasks')}</strong>
              <p>{t('nodes.syncTasksHint')}</p>
              <p>
                {device.syncTasks && device.peerSyncTasks
                  ? t('nodes.syncTasksOn')
                  : device.syncTasks
                    ? t('nodes.syncTasksWaitPeer')
                    : device.peerSyncTasks
                      ? t('nodes.syncTasksPeerOnly')
                      : t('nodes.syncTasksOff')}
              </p>
              {device.syncClockDriftMs ? (
                <Banner variant="warning">
                  {t('nodes.syncTasksClockDrift', {
                    minutes: Math.max(1, Math.round(device.syncClockDriftMs / 60000))
                  })}
                </Banner>
              ) : null}
              {device.syncTasks ? (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void manage('syncTasks', { nodeId: device.nodeId, enabled: false })}
                >
                  {t('nodes.syncTasksDisable')}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy || !connected(device)}
                  onClick={() => {
                    setConfirmSyncPeer({
                      nodeId: device.nodeId,
                      name: device.name || device.alias || short(device.nodeId),
                      localTaskCount: status.localTaskCount ?? 0
                    })
                  }}
                >
                  {t('nodes.syncTasksEnable')}
                </Button>
              )}
            </section>
          )}
          {confirmAuthorizePeer && (
            <ConfirmDialog
              title={t('nodes.highRiskGrantConfirmTitle', { name: confirmAuthorizePeer.name })}
              confirmLabel={t('hub.peerAuthorizeConfirm')}
              onClose={() => setConfirmAuthorizePeer(null)}
              onConfirm={() => {
                const target = confirmAuthorizePeer
                setConfirmAuthorizePeer(null)
                void manage('authorize', {
                  nodeId: target.nodeId,
                  grant: target.grant,
                  taskRead: target.taskRead,
                  taskWrite: target.taskWrite,
                  taskExecute: target.taskExecute,
                  syncTasks: target.syncTasks
                })
              }}
            >
              <p className="hb-confirm-copy">
                {t('nodes.highRiskGrantConfirmDesc', {
                  name: confirmAuthorizePeer.name,
                  id: short(confirmAuthorizePeer.nodeId),
                  details: [
                    confirmAuthorizePeer.grant === 'write' ? 'write' : '',
                    confirmAuthorizePeer.taskExecute ? 'taskExecute' : '',
                    confirmAuthorizePeer.syncTasks ? 'syncTasks' : ''
                  ]
                    .filter(Boolean)
                    .join(', ')
                })}
              </p>
            </ConfirmDialog>
          )}
          {confirmSyncPeer && (
            <ConfirmDialog
              title={t('nodes.syncTasksConfirmTitle', { name: confirmSyncPeer.name })}
              confirmLabel={t('nodes.syncTasksEnable')}
              onClose={() => setConfirmSyncPeer(null)}
              onConfirm={() => {
                const target = confirmSyncPeer
                setConfirmSyncPeer(null)
                void manage('syncTasks', { nodeId: target.nodeId, enabled: true })
              }}
            >
              <p className="hb-confirm-copy">
                {t('nodes.syncTasksConfirmDesc', {
                  name: confirmSyncPeer.name,
                  count: confirmSyncPeer.localTaskCount
                })}
              </p>
            </ConfirmDialog>
          )}
          <section className="hb-nodes-settings">
            <strong>{t('nodes.management')}</strong>
            <p>{t('nodes.disconnectHint')}</p>
            <div className="hb-nodes-row">
              <Button
                size="sm"
                disabled={busy}
                onClick={() => void manage('pause', { nodeId: device.nodeId, paused: !device.paused })}
              >
                {device.paused ? t('nodes.resume') : t('nodes.disconnect')}
              </Button>
              {confirmRemoval ? (
                <>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={() => void manage('revoke', { nodeId: device.nodeId })}
                  >
                    {t('nodes.confirmRemove')}
                  </Button>
                  <Button size="sm" disabled={busy} onClick={() => setConfirmRemoval(false)}>
                    {t('common.cancel')}
                  </Button>
                </>
              ) : (
                <Button size="sm" disabled={busy} onClick={() => setConfirmRemoval(true)}>
                  {t('nodes.remove')}
                </Button>
              )}
            </div>
          </section>
        </>
      )}

      {page === 'settings' && (
        <>
          <p>
            {t('nodes.local')} · {short(nodeId)}
            {status.port ? `　${t('nodes.port')} ${status.port}` : ''}
          </p>
          <div className="hb-nodes-row">
            <Button
              size="sm"
              variant={discovery ? 'secondary' : 'primary'}
              disabled={busy}
              onClick={() => void manage('discover', { enabled: !discovery })}
            >
              {t('nodes.discover')} ({discovery ? t('hub.lanOn') : t('hub.lanOff')})
            </Button>
          </div>
        </>
      )}

      {page === 'invite' && (() => {
        const inviteRemainingMs =
          inviteDeadlineMs !== undefined ? Math.max(0, inviteDeadlineMs - inviteNowMs) : undefined
        const inviteExpired = inviteRemainingMs !== undefined && inviteRemainingMs <= 0
        const inviteExpiringSoon =
          inviteRemainingMs !== undefined &&
          inviteRemainingMs > 0 &&
          inviteRemainingMs <= NODE_INVITE_REFRESH_THRESHOLD_MS

        async function handleNodeRefreshAndCopy() {
          if (refreshCopyState === 'working') return
          setRefreshCopyState('working')
          try {
            const next = await manage('invite', { host: host || hosts[0] })
            if (!next) {
              setRefreshCopyState('failed')
              return
            }
            await navigator.clipboard.writeText(next.url)
            setRefreshCopyState('copied')
          } catch {
            setRefreshCopyState('failed')
          } finally {
            if (copyFeedbackTimer.current !== null) window.clearTimeout(copyFeedbackTimer.current)
            copyFeedbackTimer.current = window.setTimeout(() => setRefreshCopyState('idle'), 1800)
          }
        }

        return (
          <>
            <p>{t('nodes.inviteHint')}</p>
            <div className="hb-nodes-row">
              {hosts.length > 1 ? (
                <Select
                  ariaLabel={t('nodes.localAddress')}
                  value={host ?? hosts[0] ?? ''}
                  onValueChange={setHost}
                  options={hosts.map((ip) => ({ value: ip, label: ip }))}
                  monospace
                />
              ) : (
                <Input
                  aria-label={t('nodes.localAddress')}
                  placeholder={t('nodes.host')}
                  value={host ?? hosts[0] ?? ''}
                  onChange={(e) => setHost(e.target.value)}
                />
              )}
              <Button
                size="sm"
                variant="primary"
                disabled={busy}
                onClick={() => void manage('invite', { host: host || hosts[0] })}
              >
                {t('nodes.generate')}
              </Button>
            </div>
            {invite && (
              <div
                className={`hb-node-invite${inviteExpired ? ' hb-node-invite--expired' : ''}`}
                data-expired={inviteExpired ? 'true' : 'false'}
              >
                {inviteRemainingMs !== undefined && (
                  <div className="hb-nodes-row">
                    <Badge
                      variant={inviteExpired ? 'danger' : inviteExpiringSoon ? 'warning' : 'neutral'}
                      data-testid="node-invite-countdown"
                    >
                      {inviteExpired
                        ? t('hub.inviteExpiredBadge')
                        : inviteExpiringSoon
                          ? t('hub.inviteExpiringSoon', { time: formatNodeInviteCountdown(inviteRemainingMs) })
                          : t('hub.inviteCountdown', { time: formatNodeInviteCountdown(inviteRemainingMs) })}
                    </Badge>
                  </div>
                )}
                <div className="hb-adapter-card__cmd">
                  <code>{invite.url}</code>
                  {inviteExpired ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy}
                      data-testid="node-invite-regenerate-btn"
                      onClick={() => void manage('invite', { host: host || hosts[0] })}
                    >
                      {t('hub.inviteRegenerate')}
                    </Button>
                  ) : inviteExpiringSoon ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy || refreshCopyState === 'working'}
                      data-testid="node-invite-refresh-copy-btn"
                      onClick={() => void handleNodeRefreshAndCopy()}
                    >
                      {refreshCopyState === 'copied'
                        ? t('hub.inviteCopyRefreshed')
                        : refreshCopyState === 'failed'
                          ? t('common.copyFailed')
                          : t('hub.inviteRefreshAndCopy')}
                    </Button>
                  ) : (
                    <CopyButton key={invite.url} variant="secondary" text={invite.url} />
                  )}
                </div>
                {inviteExpired && (
                  <p className="hb-node-invite__expired" role="status">
                    {t('hub.inviteExpiredHint')}
                  </p>
                )}
                <small className="hb-node-invite__hint">{t('hub.inviteOneTimeHint')}</small>
              </div>
            )}
          </>
        )
      })()}

      {page === 'add' && (
        <>
          <p>{t('nodes.addHint')}</p>
          <div className="hb-nodes-row">
            <Input
              aria-label={t('nodes.peerInvite')}
              placeholder="http(s)://<hub>/#pair=<nodeId>.<inviteId>.<secret>"
              value={link}
              onChange={(e) => setLink(e.target.value)}
            />
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !link.trim()}
              onClick={() => void manage('pair', { link: link.trim(), nearby: nearby || undefined })}
            >
              {t('nodes.connect')}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
