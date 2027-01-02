import { InviteDialog } from './InviteDialog.js'
import type { AccessKind } from './ConnectionOverview.js'
import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { INVITE_TTL_MS, parsePairUrl, type HubStatus, type NodeInviteResult } from '@harbor/contracts'
import {
  Badge,
  Banner,
  ChevronRightIcon,
  ConfirmDialog,
  CopyButton,
  Disclosure,
  HomeIcon,
  PlusIcon,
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
  hub, unified, dialog, dismiss,
  onBusyChange,
  pendingSasCount = 0,
  onReviewPendingSas
}: {
  readonly unified?: boolean
  readonly dialog?: AccessKind
  readonly dismiss?: () => void
  readonly hub?: HubStatus
  readonly onBusyChange?: (busy: boolean) => void
  readonly pendingSasCount?: number
  readonly onReviewPendingSas?: () => void
}) {
  const t = useT()
  const contextNodes = useContext(NodesContext)
  const { nodes: runtimeNodes, catalogItems } = useConnectionRuntime()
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
  const [confirmDiscovery, setConfirmDiscovery] = useState<{ nodeId: string; hubId: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [selected, select] = useState('')
  const [page, setPage] = useState<'home' | 'add' | 'invite' | 'settings'>('home')
  const [network, setNetwork] = useState('')
  const routes = [
    ...(hub?.allowLan ? [{ value: 'lan', label: t('hub.localNetwork') }] : []),
    ...(hub?.officialOnline ? [{ value: 'official', label: t('hub.officialTitle') }] : []),
    ...(hub?.upstreams ?? []).filter(u => u.enabled && u.online).map(u => ({ value: u.hubId, label: u.name }))
  ]
  const hubId = routes.some(r => r.value === network) ? network : routes[0]?.value
  const nodeEnabled = hub?.accessEnabled?.node ?? true
  const selectedIp = hub?.inviteHosts?.node
  const missingIp = selectedIp && !hub?.lanInterfaces?.some(i => i.address === selectedIp)
  const canInvite = nodeEnabled && (!hub || (routes.some(r => r.value === hubId) && !(hubId === 'lan' && missingIp)))
  const [invite, setInvite] = useState<NodeInviteState | null>(null)
  const [confirmHub, setConfirmHub] = useState(false)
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

  useEffect(() => {
    setConfirmSyncPeer(null)
  }, [targetHost, selected, status?.nodeId, status?.taskSyncMode])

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
          dismiss?.()
          const parsedLink = submittedLink ? parsePairUrl(submittedLink) : null
          const targetId =
            parsedLink && parsedLink.ok
              ? parsedLink.value.nodeId
              : (fields as { nodeId?: string }).nodeId
          setLink('')
          setNearby('')
          const peer = targetId ? value.peers.find((p) => p.nodeId === targetId) : undefined
          if (peer && !value.outgoingPairings?.length) openDevice(peer)
          else home()
        }
        if (action === 'revoke') home()
        if (!value.discovery) setNearby('')
        if (!value.enabled) setInvite(null)
      } catch (e) {
        if (mountedRef.current && reqId === seqRef.current && targetHostRef.current === reqHost) {
          if (action === 'pair' && message(e).includes('confirmNewHub: true')) setConfirmHub(true)
          setError(message(e))
        }
      } finally {
        if (mountedRef.current && reqId === seqRef.current && targetHostRef.current === reqHost) {
          setBusy(false)
        }
      }
      return undefined
    },
    [changed, targetHost, link, status?.peers, selected, defaultHost, dismiss]
  )

  const addresses = hub?.lanInterfaces?.map(i => i.address).join(',')
  useEffect(() => {
    setInvite(null)
  }, [hubId, selectedIp, nodeEnabled, addresses, canInvite])

  const refreshNodeInviteUrl = useCallback(async () => {
    const next = await manage('invite', { hubId })
    return next?.url
  }, [manage, hubId])

  const { state: refreshCopyState, refreshAndCopy: handleNodeRefreshAndCopy } =
    useRefreshAndCopy(refreshNodeInviteUrl)

  if (!status && dialog && hub && dismiss) return (
    <InviteDialog kind={dialog} hub={hub} target={targetHost} close={dismiss} />
  )
  if (!status) return <p>{loadError || error || t('nodes.loading')}</p>
  if (status.pairingVersion !== 3) return <>
    <p>{t('nodes.version')}</p>
    {dialog && hub && dismiss && <InviteDialog kind={dialog} hub={hub} target={targetHost} close={dismiss} />}
  </>
  const { enabled, peers, nodeId, discovery, discoverable = [] } = status
  const device = peers.find((p) => p.nodeId === selected)
  const syncHint = t(status.taskSyncMode === 'disabled' ? 'nodes.syncTasksDisabled'
    : status.taskSyncMode === 'trusted' ? 'nodes.syncTasksHint' : 'nodes.syncTasksLegacy')
  const discoveryList = <>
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
                  <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                    size="sm"
                    disabled={busy || !nodeEnabled}
                    onClick={() => setConfirmDiscovery({ nodeId: cand.nodeId, hubId: cand.hubId })}
                  >
                    {t('hub.requestPeer')}
                  </v-button>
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
                void manage('requestPeer', target)
              }}
            >
              <p className="hb-confirm-copy">{t('nodes.fullTrustHint')} {syncHint}</p>
            </ConfirmDialog>
          )}

  </>
  const defaultChoice = <>
          {peers.length > 0 && (
            <div className="hb-nodes-row">
              <span>{t('nodes.defaultHost')}</span>
              <v-select className="hb-select hb-select--default"
                aria-label={t('nodes.defaultHost')}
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
                onchange={({ detail: { value: id } }) => void manage('defaultHost', { nodeId: id === 'local' ? '' : id })}
              />
              <span>{t('nodes.defaultHint')}</span>
            </div>
          )}
  </>
  const paste = <>
          <div className="hb-nodes-row">
            <v-input className="hb-input"
              aria-label={t('nodes.peerInvite')}
              placeholder={t('nodes.peerInvite')} disabled={busy}
              value={link}
              oninput={(e) => { setLink(e.detail.value); setConfirmHub(false); setError('') }}
            />
            <v-button className="hb-btn hb-btn--primary hb-btn--sm"
              size="sm"
              disabled={busy || !nodeEnabled || !link.trim()}
              onClick={() => void manage('pair', { link: link.trim(), nearby: nearby || undefined })}
            >
              {t('nodes.connect')}
            </v-button>
          </div>
    {confirmHub && <ConfirmDialog title={t('hub.newHub')} confirmLabel={t('nodes.connect')}
      onClose={() => setConfirmHub(false)}
      onConfirm={() => { setConfirmHub(false); void manage('pair', { link: link.trim(), confirmNewHub: true }) }}>
      <p>{error}</p>
    </ConfirmDialog>}
  </>

  return (
    <div className="hb-nodes" data-testid="nodes-panel">
      {dialog && hub && dismiss && <InviteDialog kind={dialog} hub={hub} target={targetHost}
        close={() => { setError(''); setConfirmHub(false); setConfirmDiscovery(null); dismiss() }}>
        {dialog === 'node' && <section className="hb-nodes-settings">
          <strong>{t('hub.paste')}</strong>
          {paste}
          {error && !confirmHub && <Banner variant="danger">{error}</Banner>}
          <small>{t('nodes.fullTrustHint')} {syncHint}</small>
          {discoveryList}
        </section>}
      </InviteDialog>}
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

      {pendingSasCount > 0 && (
        <Banner
          variant="warning"
          data-testid="nodes-pending-sas-banner"
          action={
            onReviewPendingSas ? (
              <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" onClick={onReviewPendingSas}>
                {t('hub.pendingBannerAction')}
              </v-button>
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

      {!device && page === (unified ? 'settings' : 'home') && (
        <div className="hb-nodes-row">
          <span>{t('nodes.localName')}</span>
          <v-input className="hb-input"
            aria-label={t('nodes.localName')}
            maxlength={48}
            value={name ?? status.name ?? ''}
            oninput={(e) => setName(e.detail.value)}
          />
          <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
            size="sm"
            disabled={busy || !name?.trim() || name.trim() === status.name}
            onClick={() => void manage('rename', { name })}
          >
            {t('nodes.saveName')}
          </v-button>
        </div>
      )}

      {(device || page !== 'home') && (
        <div className="hb-nodes-row">
          <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={home}>
            {t('nodes.back')}
          </v-button>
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
          {!unified && <>
          <div className="hb-nodes-row">
            <v-button className="hb-btn hb-btn--primary hb-btn--sm" size="sm" disabled={!nodeEnabled} onClick={() => setPage('add')}>
              <PlusIcon size={15} />
              {t('nodes.add')}
            </v-button>
            {hub?.accessEnabled || enabled ? (
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={!nodeEnabled || (!!hub && !routes.length)} onClick={() => setPage('invite')}>
                {t('nodes.invite')}
              </v-button>
            ) : (
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => void manage('enable')}>
                {t('hub.lanEnable')}
              </v-button>
            )}
            <v-button className="hb-btn hb-btn--ghost hb-btn--sm" size="sm" onClick={() => setPage('settings')}>
              <SettingsIcon size={15} />
              {t('nodes.settings')}
            </v-button>
          </div>

          <div className="hb-nodes-row hb-nodes-heading">
            <strong>
              {t('nodes.myDevices')} {peers.length + 1}
            </strong>
            <span>{enabled ? t('nodes.enabled') : t('hub.lanOff')}</span>
          </div>

          </>}
          <v-button className="hb-node-device" onClick={() => setPage('settings')}>
            <HomeIcon size={20} />
            <span className="hb-node-info">
              <strong>{status.name || t('nodes.local')}</strong>
              {t('hub.current')} · {short(nodeId)}
            </span>
            <Badge variant="neutral">{t('nodes.local')}</Badge>
            <ChevronRightIcon size={16}/>
          </v-button>

          {peers.map((p) => {
            const peerPending = p.linkState === 'pending_sas' || p.linkState === 'handshaking'
            return (
              <v-button className="hb-node-device" key={p.nodeId} onClick={() => openDevice(p)}>
                <ServerIcon size={20} />
                <span className="hb-node-info">
                  <strong>{p.name || p.alias || t('nodes.remote')}</strong>
                  {connectionHint(p, t)}
                  {!targetHost && connected(p) && catalogItems[p.nodeId]?.error && (
                    <small>{t('nodes.syncFailed')} · {catalogItems[p.nodeId]?.error}</small>
                  )}
                </span>
                {p.online && (p.candidateHubCount ?? 0) > 1 && (
                  <Badge variant="neutral">{t('hub.backupRoutes', { count: p.candidateHubCount ?? 0 })}</Badge>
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
              </v-button>
            )
          })}

          {!unified && <>{discoveryList}{defaultChoice}</>}
        </>
      )}

      {device && (
        <>
          {!targetHost && connected(device) && catalogItems[device.nodeId]?.error && (
            <div className="hb-nodes-row">
              <span>{t('nodes.syncFailed')} · {catalogItems[device.nodeId]?.error}</span>
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm"
                onClick={catalogItems[device.nodeId]?.retry}>{t('workbench.retry')}</v-button>
            </div>
          )}
          {connected(device) && (
            <div className="hb-nodes-row">
              <span>{t('nodes.deviceName')}</span>
              <v-input className="hb-input"
                aria-label={t('nodes.deviceName')}
                maxlength={48}
                value={peerName}
                oninput={(e) => setPeerName(e.detail.value)}
              />
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                size="sm"
                onClick={() => void renamePeer(device)}
                disabled={
                  busy ||
                  Boolean(targetHost) ||
                  !peerName.trim() ||
                  peerName.trim() === device.name
                }
              >
                {t('nodes.saveName')}
              </v-button>
              <small>{t('nodes.renameHint')}</small>
            </div>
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
          {(device.allowWorkbench || connected(device)) && (
            <section className="hb-nodes-settings">
              <strong>{t('nodes.syncTasks')}</strong>
              <p>{syncHint}</p>
              {status.taskSyncMode !== 'disabled' && <p>
                {device.syncTasks && device.peerSyncTasks
                  ? t('nodes.syncTasksOn')
                  : device.syncTasks
                    ? t('nodes.syncTasksWaitPeer')
                    : device.peerSyncTasks
                      ? t('nodes.syncTasksPeerOnly')
                      : t('nodes.syncTasksOff')}
              </p>}
              {device.syncClockDriftMs ? (
                <Banner variant="warning">
                  {t('nodes.syncTasksClockDrift', {
                    minutes: Math.max(1, Math.round(device.syncClockDriftMs / 60000))
                  })}
                </Banner>
              ) : null}
              {device.syncTasks ? (
                <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                  size="sm"
                  disabled={busy}
                  onClick={() => void manage('syncTasks', { nodeId: device.nodeId, enabled: false })}
                >
                  {t('nodes.syncTasksDisable')}
                </v-button>
              ) : (
                <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                  size="sm"
                  disabled={busy || !connected(device) || status.taskSyncMode === 'disabled'}
                  onClick={() => {
                    setConfirmSyncPeer({
                      nodeId: device.nodeId,
                      name: device.name || device.alias || short(device.nodeId),
                      localTaskCount: status.localTaskCount ?? 0
                    })
                  }}
                >
                  {t('nodes.syncTasksEnable')}
                </v-button>
              )}
            </section>
          )}
          {confirmSyncPeer?.nodeId === device.nodeId && connected(device) && status.taskSyncMode !== 'disabled' && (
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
              <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                size="sm"
                disabled={busy}
                onClick={() => void manage('pause', { nodeId: device.nodeId, paused: !device.paused })}
              >
                {device.paused ? t('nodes.resume') : t('nodes.disconnect')}
              </v-button>
              {confirmRemoval ? (
                <>
                  <v-button className="hb-btn hb-btn--danger hb-btn--sm"
                    size="sm"
                    disabled={busy}
                    onClick={() => void manage('revoke', { nodeId: device.nodeId })}
                  >
                    {t('nodes.confirmRemove')}
                  </v-button>
                  <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => setConfirmRemoval(false)}>
                    {t('common.cancel')}
                  </v-button>
                </>
              ) : (
                <v-button className="hb-btn hb-btn--secondary hb-btn--sm" size="sm" disabled={busy} onClick={() => setConfirmRemoval(true)}>
                  {t('nodes.remove')}
                </v-button>
              )}
            </div>
          </section>
        </>
      )}

      {page === 'settings' && (
        <>
          {unified && defaultChoice}
          <p>
            {t('nodes.local')} · {short(nodeId)}
            {status.port ? `　${t('nodes.port')} ${status.port}` : ''}
          </p>
          <div className="hb-nodes-row">
            <v-button className={`hb-btn hb-btn--${discovery ? 'secondary' : 'primary'} hb-btn--sm`}
              size="sm"
              disabled={busy}
              onClick={() => void manage('discover', { enabled: !discovery })}
            >
              {t('nodes.discover')} ({discovery ? t('hub.lanOn') : t('hub.lanOff')})
            </v-button>
          </div>
        </>
      )}

      {page === 'invite' && (
        <>
          <p>{t('nodes.inviteHint')}</p>
          <div className="hb-nodes-row">
            {routes.length > 1 && (
              <v-select className="hb-select hb-select--default" aria-label={t('hub.inviteNetwork')}
                value={hubId ?? ''} options={routes} onchange={e => setNetwork(e.detail.value)} />
            )}
            <v-button className="hb-btn hb-btn--primary hb-btn--sm"
              size="sm"
              disabled={busy || !canInvite}
              onClick={() => void manage('invite', { hubId })}
            >
              {t('nodes.generate')}
            </v-button>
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
                  <v-button className="hb-btn hb-btn--primary hb-btn--sm"
                    size="sm"
                    disabled={busy}
                    data-testid="node-invite-regenerate-btn"
                    onClick={() => void manage('invite', { hubId })}
                  >
                    {t('hub.inviteRegenerate')}
                  </v-button>
                ) : inviteExpiringSoon ? (
                  <v-button className="hb-btn hb-btn--secondary hb-btn--sm"
                    size="sm"
                    disabled={busy || refreshCopyState === 'working'}
                    data-testid="node-invite-refresh-copy-btn"
                    onClick={() => void handleNodeRefreshAndCopy()}
                  >
                    {refreshCopyState === 'copied'
                      ? t('hub.inviteCopyRefreshed')
                      : refreshCopyState === 'failed'
                        ? t('common.copyFailed')
                        : t('hub.inviteRefreshAndCopy')}
                  </v-button>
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
          {paste}
          <p>{t('nodes.addHint')}</p>
          <p>{t('nodes.fullTrustHint')} {syncHint}</p>
        </>
      )}
    </div>
  )
}

export function TargetNodesPanel({
  host,
  connected: isConn,
  hub, unified, dialog, dismiss,
  onBusyChange,
  pendingSasCount,
  onReviewPendingSas
}: {
  readonly host: string
  readonly connected: boolean
  readonly unified?: boolean
  readonly dialog?: AccessKind
  readonly dismiss?: () => void
  readonly hub?: HubStatus
  readonly onBusyChange?: (busy: boolean) => void
  readonly pendingSasCount?: number
  readonly onReviewPendingSas?: () => void
}) {
  const nodes = useNodes(isConn ? (host || 'local') : '', 0, host)
  return (
    <NodesContext.Provider value={nodes}>
      <NodePanel
        unified={unified} dialog={dialog} dismiss={dismiss} hub={hub}
        onBusyChange={onBusyChange}
        pendingSasCount={pendingSasCount}
        onReviewPendingSas={onReviewPendingSas}
      />
    </NodesContext.Provider>
  )
}
