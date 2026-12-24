import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { INVITE_TTL_MS, parsePairUrl, type NodeInviteResult } from '@harbor/contracts'
import {
  Badge,
  Banner,
  Button,
  ChevronRightIcon,
  ConfirmDialog,
  CopyButton,
  Disclosure,
  HomeIcon,
  Input,
  PlusIcon,
  Select,
  ServerIcon,
  SettingsIcon,
  StatusDot,
  useT
} from '../../design-system/index.js'
import {
  NodesContext,
  connected,
  connectionService,
  defaultHostStorageKey,
  isPeerReadOnly,
  short,
  useConnectionRuntime,
  useNodes,
  type NodePeer
} from '../../state-connection/index.js'
import { connectionHint, connectionLabel, message } from './connection-helpers.js'
import { formatInviteCountdown, useInviteCountdown, useRefreshAndCopy } from './invite-countdown.js'

type NodeInviteState = {
  readonly url: string
  readonly expiresAtMs: number
  readonly serverTimeMs?: number
  readonly ttlMs?: number
}

function isNodeInviteResult(value: unknown): value is NodeInviteResult {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof (value as NodeInviteResult).url === 'string' &&
      typeof (value as NodeInviteResult).expiresAtMs === 'number'
  )
}

export function NodePanel({
  onBusyChange,
  pendingSasCount = 0,
  onReviewPendingSas
}: {
  readonly onBusyChange?: (busy: boolean) => void
  readonly pendingSasCount?: number
  readonly onReviewPendingSas?: () => void
}) {
  const t = useT()
  const contextNodes = useContext(NodesContext)
  const runtimeNodes = useConnectionRuntime().nodes
  const nodes = contextNodes ?? runtimeNodes
  const status = nodes?.status
  const changed = nodes?.changed
  const loadError = nodes?.error ?? ''
  const defaultHost = nodes?.preferred ?? ''
  const targetHost = nodes?.targetHost ?? ''

  const [error, setError] = useState('')
  const [peerName, setPeerName] = useState('')
  const [name, setName] = useState<string>()
  const [confirmRemoval, setConfirmRemoval] = useState(false)
  const [confirmSyncPeer, setConfirmSyncPeer] = useState<{
    nodeId: string
    name: string
    localTaskCount: number
  } | null>(null)
  const [confirmTrustPeer, setConfirmTrustPeer] = useState(false)
  const [confirmDiscovery, setConfirmDiscovery] = useState<{ nodeId: string; hubId: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [selected, select] = useState('')
  const [page, setPage] = useState<'home' | 'add' | 'invite' | 'settings'>('home')
  const [host, setHost] = useState<string>()
  const [invite, setInvite] = useState<NodeInviteState | null>(null)
  const [link, setLink] = useState('')
  const [invitedFrom, setInvitedFrom] = useState<string[]>([])
  const [nearby, setNearby] = useState('')

  const mountedRef = useRef(true)
  const seqRef = useRef(0)
  const targetHostRef = useRef(targetHost)
  targetHostRef.current = targetHost

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    onBusyChange?.(busy)
  }, [busy, onBusyChange])

  const {
    remainingMs: inviteRemainingMs,
    expired: inviteExpired,
    expiringSoon: inviteExpiringSoon
  } = useInviteCountdown(invite?.url, invite?.expiresAtMs, invite?.serverTimeMs)

  function openDevice(peer: NodePeer) {
    setPage('home')
    setError('')
    setInvite(null)
    select(peer.nodeId)
    setPeerName(peer.name ?? peer.alias ?? '')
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

  async function renamePeer(device: NodePeer) {
    if (targetHost || !changed) return
    const reqHost = targetHost
    const reqId = ++seqRef.current
    const cleanName = peerName.trim()
    setBusy(true)
    setError('')
    try {
      const result = await connectionService.renameDevice(device.nodeId, cleanName)
      if (!result.ok) throw Error(result.error.message)
      const next = await connectionService.nodeStatus(reqHost)
      if (!next.ok) throw Error(next.error.message)
      if (!mountedRef.current || reqId !== seqRef.current || targetHostRef.current !== reqHost) return
      changed(next.value)
    } catch (e) {
      if (mountedRef.current && reqId === seqRef.current && targetHostRef.current === reqHost) {
        setError(message(e))
      }
    } finally {
      if (mountedRef.current && reqId === seqRef.current && targetHostRef.current === reqHost) {
        setBusy(false)
      }
    }
  }

  const manage = useCallback(
    async (action: string, fields: Record<string, unknown> = {}): Promise<NodeInviteState | undefined> => {
      if (!changed) return undefined
      const reqHost = targetHost
      const reqId = ++seqRef.current
      const submittedLink = link.trim()
      const currentPeerIds = status?.peers.map((p) => p.nodeId) ?? []
      const currentSelected = selected
      const currentDefaultHost = defaultHost
      setBusy(true)
      setError('')
      try {
        const res = await connectionService.nodeManage({ action, ...fields }, reqHost)
        if (!res.ok) throw Error(res.error.message)
        if (!mountedRef.current || reqId !== seqRef.current || targetHostRef.current !== reqHost) {
          return undefined
        }
        const value = res.value
        if (typeof value === 'string') {
          const now = Date.now()
          const nextInvite: NodeInviteState = {
            url: value,
            expiresAtMs: now + INVITE_TTL_MS,
            serverTimeMs: now,
            ttlMs: INVITE_TTL_MS
          }
          setInvitedFrom(currentPeerIds)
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
          setInvitedFrom(currentPeerIds)
          setInvite(nextInvite)
          return nextInvite
        }
        if (action === 'revoke' && currentDefaultHost === currentSelected) {
          localStorage.removeItem(defaultHostStorageKey(value.nodeId))
        }
        if (action === 'rename') setName(undefined)
        changed(value)
        if (action === 'pair' || action === 'requestPeer') {
          const parsedLink = submittedLink ? parsePairUrl(submittedLink) : null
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
        if (mountedRef.current && reqId === seqRef.current && targetHostRef.current === reqHost) {
          setError(message(e))
        }
      } finally {
        if (mountedRef.current && reqId === seqRef.current && targetHostRef.current === reqHost) {
          setBusy(false)
        }
      }
      return undefined
    },
    [changed, targetHost, link, status?.peers, selected, defaultHost]
  )

  const refreshNodeInviteUrl = useCallback(async () => {
    const hosts = status?.hosts ?? []
    const next = await manage('invite', { host: host || hosts[0] })
    return next?.url
  }, [manage, host, status?.hosts])

  const { state: refreshCopyState, refreshAndCopy: handleNodeRefreshAndCopy } =
    useRefreshAndCopy(refreshNodeInviteUrl)

  if (!status) return <p>{loadError || error || t('nodes.loading')}</p>
  if (status.pairingVersion !== 2 && status.pairingVersion !== 3) return <p>{t('nodes.version')}</p>
  const { enabled, peers, nodeId, hosts, discovery, discoverable = [] } = status
  const device = peers.find((p) => p.nodeId === selected)

  return (
    <div className="hb-nodes" data-testid="nodes-panel">
      {pendingSasCount > 0 && (
        <Banner
          variant="warning"
          data-testid="nodes-pending-sas-banner"
          action={
            onReviewPendingSas ? (
              <Button size="sm" variant="primary" onClick={onReviewPendingSas}>
                {t('hub.pendingBannerAction')}
              </Button>
            ) : undefined
          }
        >
          {t('hub.pendingBannerNotice', { count: pendingSasCount })}
        </Banner>
      )}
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
            <StatusDot tone="idle" />
            {t('nodes.online')}
          </div>

          {peers.map((p) => {
            const peerPending = p.linkState === 'pending_sas' || p.linkState === 'handshaking'
            return (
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
                      : peerPending
                        ? 'warning'
                        : connected(p) || (p.online && p.supportsControl && p.allowWorkbench)
                          ? 'idle'
                          : 'muted'
                  }
                  pulse={peerPending}
                />
                {connectionLabel(p, t)}
                <ChevronRightIcon size={16} />
              </button>
            )
          })}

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
                    onClick={() => setConfirmDiscovery({ nodeId: cand.nodeId, hubId: cand.hubId })}
                  >
                    {t('hub.requestPeer')}
                  </Button>
                </div>
              ))}
            </section>
          )}

          {confirmDiscovery && (
            <ConfirmDialog
              title={t('nodes.confirmTrust')}
              confirmLabel={t('hub.requestPeer')}
              onClose={() => setConfirmDiscovery(null)}
              onConfirm={() => {
                const target = confirmDiscovery
                setConfirmDiscovery(null)
                void manage('requestPeer', { ...target, fullTrust: true })
              }}
            >
              <p className="hb-confirm-copy">{t('nodes.fullTrustHint')}</p>
            </ConfirmDialog>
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
                disabled={
                  busy ||
                  Boolean(targetHost) ||
                  isPeerReadOnly(device) ||
                  !peerName.trim() ||
                  peerName.trim() === device.name
                }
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
              {!device.fullTrust && <p>{t('nodes.legacyTrustHint')}</p>}
              <div className="hb-nodes-row">
                {!device.fullTrust && (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy || !device.online}
                    onClick={() => setConfirmTrustPeer(true)}
                  >
                    {t('nodes.confirmTrust')}
                  </Button>
                )}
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
          {confirmTrustPeer && (
            <ConfirmDialog
              title={t('nodes.confirmTrust')}
              confirmLabel={t('nodes.confirmTrust')}
              onClose={() => setConfirmTrustPeer(false)}
              onConfirm={() => {
                setConfirmTrustPeer(false)
                void manage('confirmFullTrust', { nodeId: device.nodeId })
              }}
            >
              <p className="hb-confirm-copy">{t('nodes.fullTrustHint')}</p>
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

      {page === 'invite' && (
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
                        ? t('hub.inviteExpiringSoon', { time: formatInviteCountdown(inviteRemainingMs) })
                        : t('hub.inviteCountdown', { time: formatInviteCountdown(inviteRemainingMs) })}
                  </Badge>
                </div>
              )}
              <div className={`hb-pref-card__code${inviteExpired ? ' hb-pref-card__code--expired' : ''}`}>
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
      )}

      {page === 'add' && (
        <>
          <p>{t('nodes.addHint')}</p>
          <p>{t('nodes.fullTrustHint')}</p>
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
              onClick={() => void manage('pair', { link: link.trim(), nearby: nearby || undefined, fullTrust: true })}
            >
              {t('nodes.connect')}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

export function TargetNodesPanel({
  host,
  connected: isConn,
  onBusyChange,
  pendingSasCount,
  onReviewPendingSas
}: {
  readonly host: string
  readonly connected: boolean
  readonly onBusyChange?: (busy: boolean) => void
  readonly pendingSasCount?: number
  readonly onReviewPendingSas?: () => void
}) {
  const nodes = useNodes(isConn ? (host || 'local') : '', 0, host)
  return (
    <NodesContext.Provider value={nodes}>
      <NodePanel
        onBusyChange={onBusyChange}
        pendingSasCount={pendingSasCount}
        onReviewPendingSas={onReviewPendingSas}
      />
    </NodesContext.Provider>
  )
}
