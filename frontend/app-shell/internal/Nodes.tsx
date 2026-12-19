import { createContext, useContext, useEffect, useState } from 'react'
import type { NodeStatus } from '@harbor/contracts'
import {
  Banner, Button, ConfirmDialog, CopyButton, Disclosure, useT, type TranslatorFn, t as translate,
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
  return p.online && !p.paused && p.supportsControl && p.workbench === true
}
export function connectionLabel(p: Peer, t: TranslatorFn) {
  if (p.paused) return t('nodes.disconnected')
  if (!p.online) return t('nodes.offline')
  if (!p.supportsControl) return t('nodes.update')
  if (connected(p)) return t('nodes.connected')
  if (p.allowWorkbench) return t('nodes.incoming')
  return p.address ? t('nodes.waitPeer') : t('nodes.waitLocal')
}
function connectionHint(p: Peer, t: TranslatorFn) {
  if (p.paused) return t('nodes.resumeHint')
  if (!p.online) return t('nodes.offlineHint')
  if (!p.supportsControl) return t('nodes.updateHint')
  if (connected(p)) return p.allowWorkbench ? t('nodes.both') : t('nodes.outbound')
  if (p.allowWorkbench) return t('nodes.inbound')
  return p.address
    ? t('nodes.peerHint')
    : t('nodes.localHint')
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

export function useNodes(connection: string) {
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
          setError(message(e))
        }
      } finally {
        running = false
      }
    }
    void update()
    const off = client.onServerEvent((e) => {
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
  }, [connection, refresh])
  return {
    status: connection ? status : undefined,
    error,
    preferred: status?.enabled
      ? (status.defaultHost ?? localStorage.getItem(defaultKey(status.nodeId)) ?? '')
      : '',
    changed: (next: NodeStatus) => {
      setStatus(next)
      reload((n) => n + 1)
    }
  }
}

type Nodes = ReturnType<typeof useNodes>
export const NodesContext = createContext<Nodes | null>(null)

export function NodePanel() {
  const t = useT()
  const { status, changed, error: loadError, preferred: defaultHost } = useContext(NodesContext)!
  const [error, setError] = useState('')
  const [peerName, setPeerName] = useState('')
  const [name, setName] = useState<string>()
  const [confirmRemoval, setConfirmRemoval] = useState(false)
  const [confirmSyncPeer, setConfirmSyncPeer] = useState<{ nodeId: string; name: string; localTaskCount: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [selected, select] = useState('')
  const [page, setPage] = useState<'home' | 'add' | 'invite' | 'settings'>('home')
  function openDevice(peer: Peer) {
    setPage('home')
    setError('')
    setInvite('')
    select(peer.nodeId)
    setPeerName(peer.name ?? peer.alias ?? '')
    setConfirmRemoval(false)
  }
  function home() {
    select('')
    setPage('home')
    setError('')
  }
  const [host, setHost] = useState<string>()
  const [invite, setInvite] = useState('')
  const [link, setLink] = useState('')
  const [invitedFrom, setInvitedFrom] = useState<string[]>([])
  useEffect(() => {
    if (page !== 'invite' || !invite) return
    const incoming = status?.peers.find((p) => !p.address && p.online && !invitedFrom.includes(p.nodeId))
    if (incoming) openDevice(incoming)
  }, [status, page, invite, invitedFrom])
  const [nearby, setNearby] = useState('')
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

  async function manage(action: string, fields = {}) {
    setBusy(true)
    setError('')
    try {
      const value = await rpc<NodeStatus | string>('node.manage', { action, ...fields })
      if (typeof value === 'string') {
        setInvitedFrom(status?.peers.map((p) => p.nodeId) ?? [])
        setInvite(value)
      } else {
        if (action === 'revoke' && defaultHost === selected) {
          localStorage.removeItem(defaultKey(value.nodeId))
        }
        if (action === 'rename') setName(undefined)
        changed(value)
        if (action === 'pair') {
          setLink('')
          setNearby('')
          const peer = value.peers.find((p) => p.nodeId === link.trim().split('/')[3])
          if (peer) openDevice(peer)
          else home()
        }
        if (action === 'revoke' || !value.enabled) home()
        if (!value.enabled || !value.discovery) setNearby('')
        if (!value.enabled) setInvite('')
      }
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  if (!status) return <p>{loadError || error || t('nodes.loading')}</p>
  if (status.pairingVersion !== 2) return <p>{t('nodes.version')}</p>
  const { enabled, peers, nodeId, hosts, discovery } = status
  const device = peers.find((p) => p.nodeId === selected)
  return (
    <div className="hb-nodes">
      {(error || loadError) && <Banner variant="danger">{error || loadError}</Banner>}
      {!device && page === 'home' && (
        <div className="hb-nodes-row">
          {t('nodes.localName')}
          <input
            aria-label={t('nodes.localName')}
            maxLength={48}
            value={name ?? status.name ?? ''}
            onChange={(e) => setName(e.target.value)}
          />
          <Button
            disabled={busy || !name?.trim() || name.trim() === status.name}
            onClick={() => manage('rename', { name })}
          >
            {t('nodes.saveName')}
          </Button>
        </div>
      )}
      {!enabled ? (
        <>
          <strong>{t('nodes.disabled')}</strong>
          <p>{t('nodes.enableHint')}</p>
          <Button variant="primary" disabled={busy} onClick={() => manage('enable')}>
            {t('nodes.enable')}
          </Button>
        </>
      ) : (
        <>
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
                <Button variant="primary" onClick={() => setPage('add')}>
                  <PlusIcon size={15} />
                  {t('nodes.add')}
                </Button>
                <Button onClick={() => setPage('invite')}>{t('nodes.invite')}</Button>
              </div>
              <div className="hb-nodes-row hb-nodes-heading">
                <strong>{t('nodes.myDevices')} {peers.length + 1}</strong>
                <span>{t('nodes.enabled')}</span>
              </div>
            </>
          )}
          {page === 'home' && !device && (
            <>
              <div className="hb-node-device">
                <HomeIcon size={20} />
                <span className="hb-node-info">
                  <strong>{t('nodes.local')}</strong>
                  {status.name}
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
                  <StatusDot
                    tone={
                      connected(p) || (p.online && p.supportsControl && p.allowWorkbench)
                        ? 'running'
                        : 'muted'
                    }
                  />
                  {connectionLabel(p, t)}
                  <ChevronRightIcon size={16} />
                </button>
              ))}
              <div className="hb-nodes-row">
                {t('nodes.defaultHost')}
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
                              (peers.find((p) => p.nodeId === defaultHost)?.name ?? t('nodes.original')) + ' · ' + t('nodes.offline'),
                            disabled: true
                          }
                        ]
                      : [])
                  ]}
                  onValueChange={(id) => void manage('defaultHost', { nodeId: id === 'local' ? '' : id })}
                />
                <span>{t('nodes.defaultHint')}</span>
              </div>
            </>
          )}
          {device && (
            <>
              {connected(device) && (
                <div className="hb-nodes-row">
                  {t('nodes.deviceName')}
                  <input
                    aria-label={t('nodes.deviceName')}
                    maxLength={48}
                    value={peerName}
                    onChange={(e) => setPeerName(e.target.value)}
                  />
                  <Button
                    onClick={() => void renamePeer(device)}
                    disabled={busy || !peerName.trim() || peerName.trim() === device.name}
                  >
                    {t('nodes.saveName')}
                  </Button>
                  <small>{t('nodes.renameHint')}</small>
                </div>
              )}
              <Disclosure summary={t('nodes.connectionInfo')}>
                <p>{t('nodes.deviceId')}　{device.nodeId}</p>
                {device.address && <p>{t('nodes.address')}　{device.address}</p>}
              </Disclosure>
              <section className="hb-nodes-settings">
                <strong>{connectionLabel(device, t)}</strong>
                <p>{connectionHint(device, t)}</p>
                {!connected(device) && device.online && device.supportsControl && (
                  <p>{t('nodes.localId')}　{short(nodeId)}　{t('nodes.verifyId')}</p>
                )}
              </section>
              {(device.allowWorkbench || (device.online && device.supportsControl)) && (
                <section className="hb-nodes-settings">
                  <strong>
                    {device.allowWorkbench
                      ? t('nodes.allowed')
                      : device.address || connected(device)
                        ? t('nodes.reverse')
                        : t('nodes.request')}
                  </strong>
                  <p>
                    {t('nodes.trustHint')}
                  </p>
                  {device.allowWorkbench ? (
                    <Button
                      size="sm"
                      disabled={busy}
                      onClick={() => manage('deauthorize', { nodeId: device.nodeId })}
                    >
                      {t('nodes.revoke')}
                    </Button>
                  ) : (
                    <>
                      <p>
                        {t('nodes.verifyPeer')}　<strong>{short(device.nodeId)}</strong>
                      </p>
                      <Button
                        variant="primary"
                        disabled={busy}
                        onClick={() => manage('authorize', { nodeId: device.nodeId })}
                      >
                        {t('nodes.allow')}
                      </Button>
                    </>
                  )}
                </section>
              )}
              {device.allowWorkbench && (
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
                    onClick={() => manage('pause', { nodeId: device.nodeId, paused: !device.paused })}
                  >
                    {device.paused ? t('nodes.resume') : t('nodes.disconnect')}
                  </Button>
                  {confirmRemoval ? (
                    <>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() => manage('revoke', { nodeId: device.nodeId })}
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
          {page === 'home' && !device && (
            <div className="hb-nodes-settings">
              <Button variant="ghost" onClick={() => setPage('settings')}>
                <SettingsIcon size={15} />
                {t('nodes.settings')}
              </Button>
            </div>
          )}
          {page === 'settings' && (
            <>
              <p>
                {t('nodes.local')} · {short(nodeId)}　{t('nodes.port')} {status.port}
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={discovery}
                  disabled={busy}
                  onChange={(e) => manage('discover', { enabled: e.target.checked })}
                />
                {t('nodes.discover')}
              </label>

              <p>{t('nodes.disableHint')}</p>
              <Button disabled={busy} onClick={() => manage('disable')}>
                {t('nodes.disable')}
              </Button>
            </>
          )}

          {page === 'invite' && (
            <>
              <p>
                {t('nodes.inviteHint')}
              </p>
              <div className="hb-nodes-row">
                <input
                  list="node-hosts"
                  aria-label={t('nodes.localAddress')}
                  placeholder={t('nodes.host')}
                  value={host ?? hosts[0] ?? ''}
                  onChange={(e) => setHost(e.target.value)}
                />
                <datalist id="node-hosts">
                  {hosts.map((ip) => (
                    <option key={ip} value={ip} />
                  ))}
                </datalist>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => manage('invite', { host: host || hosts[0] })}
                >
                  {t('nodes.generate')}
                </Button>
              </div>
              {invite && (
                <div className="hb-nodes-row">
                  <input readOnly aria-label={t('nodes.localInvite')} value={invite} onFocus={(e) => e.target.select()} />
                  <CopyButton key={invite} variant="secondary" text={invite} />
                </div>
              )}
            </>
          )}
          {page === 'add' && (
            <>
              <p>
                {t('nodes.addHint')}
              </p>
              {discovery && (
                <div className="hb-nodes-row">
                  <Select
                    ariaLabel={t('nodes.nearby')}
                    value={nearby || 'direct'}
                    onValueChange={(id) => setNearby(id === 'direct' ? '' : id)}
                    options={[
                      { value: 'direct', label: t('nodes.direct') },
                      ...status.nearby.map((n) => ({
                        value: n.nodeId,
                        label: short(n.nodeId) + ' · ' + n.host
                      }))
                    ]}
                  />
                  <span>{t('nodes.discoveryHint')}</span>
                </div>
              )}
              <div className="hb-nodes-row">
                <input
                  aria-label={t('nodes.peerInvite')}
                  placeholder={t('nodes.placeholder')}
                  value={link}
                  onChange={(e) => setLink(e.target.value)}
                />
                <Button
                  size="sm"
                  disabled={busy || !link.trim()}
                  onClick={() => manage('pair', { link: link.trim(), nearby: nearby || undefined })}
                >
                  {t('nodes.connect')}
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}
