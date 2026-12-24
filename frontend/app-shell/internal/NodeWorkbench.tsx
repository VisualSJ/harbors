import { useEffect, useMemo, useRef, useState } from 'react'
import {
  hostKey,
  resourceHost,
  type NodeStatus,
  type SessionRecord,
  type BotRecord,
  type WorkspaceInfo
} from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'
import { subscribeRemoteSessionEvent, useTerminalsStore } from '../../state-terminals/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { subscribeRemoteBotUpdated } from '../../state-bots/index.js'
import { subscribeRemoteWorkspaceUpdated } from '../../state-workspaces/index.js'
import {
  Badge,
  Button,
  HostLabel,
  Popover,
  ServerIcon,
  StatusDot,
  StatusIcon,
  allocateHostTones,
  resolveHostTone,
  useT,
  type StatusDotTone
} from '../../design-system/index.js'
import type { ConnectionSnapshot } from '../../protocol-client/index.js'
import { connected, connectionLabel, isPeerReadOnly, message } from './Nodes.js'
import type { PeerHost } from '../../plugin-api/index.js'

type Peer = NodeStatus['peers'][number]
interface Catalog {
  bots: BotRecord[]
  workspaces: WorkspaceInfo[]
  sessions: SessionRecord[]
}
type Entry = {
  catalog?: Catalog
  error?: string
}
export function peerName(p: Peer) {
  return p.name || p.alias || '远程设备'
}
export function retainedOffline(p: Peer) {
  return !p.online && !p.paused && p.workbench === true
}
async function readCatalog(peer: Peer): Promise<Catalog> {
  const id = peer.nodeId
  const [bots, workspaces, sessions] = await Promise.all([
    client.callHost<BotRecord[]>(id, 'bot.list'),
    client.callHost<WorkspaceInfo[]>(id, 'workspace.list'),
    client.callHost<SessionRecord[]>(id, 'session.list', { includeArchived: true })
  ])
  if (!bots.ok) throw Error(bots.error.message)
  if (!workspaces.ok) throw Error(workspaces.error.message)
  if (!sessions.ok) throw Error(sessions.error.message)
  if (
    !Array.isArray(bots.value) ||
    !Array.isArray(workspaces.value) ||
    !Array.isArray(sessions.value) ||
    bots.value.some(
      (b) =>
        resourceHost(b.botId) !== id || typeof b.name !== 'string'
    ) ||
    workspaces.value.some((w) => resourceHost(w.workspaceId) !== id || typeof w.name !== 'string') ||
    sessions.value.some((s) => resourceHost(s.sessionId) !== id || resourceHost(s.workspaceId) !== id)
  )
    throw Error('设备返回的数据无效')
  return {
    bots: bots.value,
    workspaces: workspaces.value.filter((w) => w.workspaceId !== hostKey(id, '__harbor_bots__')),
    sessions: sessions.value
  }
}

interface CatalogOverlay {
  readonly bots: Map<string, BotRecord>
  readonly workspaces: Map<string, WorkspaceInfo>
  readonly sessions: Map<string, SessionRecord | null>
}

function upsertById<T>(list: readonly T[], item: T, getId: (value: T) => string): T[] {
  const id = getId(item)
  const index = list.findIndex((existing) => getId(existing) === id)
  if (index === -1) return [...list, item]
  return list.map((existing, idx) => (idx === index ? item : existing))
}

export function mergeCatalogWithOverlay(catalog: Catalog, overlay: CatalogOverlay): Catalog {
  let bots = [...catalog.bots]
  for (const bot of overlay.bots.values()) {
    bots = upsertById(bots, bot, (item) => item.botId)
  }
  let workspaces = [...catalog.workspaces]
  for (const workspace of overlay.workspaces.values()) {
    workspaces = upsertById(workspaces, workspace, (item) => item.workspaceId)
  }
  let sessions = [...catalog.sessions]
  for (const [sessionId, session] of overlay.sessions) {
    if (session === null) {
      sessions = sessions.filter((item) => item.sessionId !== sessionId)
    } else {
      sessions = upsertById(sessions, session, (item) => item.sessionId)
    }
  }
  return { bots, workspaces, sessions }
}

export function useNodeCatalog(status: NodeStatus | undefined, connection: string, reconnectEpoch = 0) {
  const [items, setItems] = useState<Record<string, Entry>>({})
  const requests = useRef(
    new Map<
      string,
      {
        dirty: boolean
        overlay: CatalogOverlay
      }
    >()
  )
  useEffect(() => {
    setItems({})
    requests.current.clear()
    return () => requests.current.clear()
  }, [connection])
  useEffect(() => {
    const unsubBot = subscribeRemoteBotUpdated((bot) => {
      const host = resourceHost(bot.botId)
      if (!host) return
      const inFlight = requests.current.get(host)
      if (inFlight) inFlight.overlay.bots.set(bot.botId, bot)
      setItems((old) => {
        const entry = old[host]
        const base = entry?.catalog ?? { bots: [], workspaces: [], sessions: [] }
        return {
          ...old,
          [host]: {
            ...entry,
            catalog: {
              ...base,
              bots: upsertById(base.bots, bot, (item) => item.botId)
            }
          }
        }
      })
    })
    const unsubWs = subscribeRemoteWorkspaceUpdated((workspace) => {
      const host = resourceHost(workspace.workspaceId)
      if (!host) return
      const inFlight = requests.current.get(host)
      if (inFlight) inFlight.overlay.workspaces.set(workspace.workspaceId, workspace)
      setItems((old) => {
        const entry = old[host]
        const base = entry?.catalog ?? { bots: [], workspaces: [], sessions: [] }
        return {
          ...old,
          [host]: {
            ...entry,
            catalog: {
              ...base,
              workspaces: upsertById(base.workspaces, workspace, (item) => item.workspaceId)
            }
          }
        }
      })
    })
    const unsubSession = subscribeRemoteSessionEvent((event) => {
      const sessionId = event.type === 'upsert' ? event.session.sessionId : event.sessionId
      const host = resourceHost(sessionId)
      if (!host) return
      const inFlight = requests.current.get(host)
      if (inFlight) {
        inFlight.overlay.sessions.set(sessionId, event.type === 'upsert' ? event.session : null)
      }
      setItems((old) => {
        const entry = old[host]
        if (!entry?.catalog && event.type === 'remove') return old
        const base = entry?.catalog ?? { bots: [], workspaces: [], sessions: [] }
        const nextSessions =
          event.type === 'remove'
            ? base.sessions.filter((item) => item.sessionId !== sessionId)
            : upsertById(base.sessions, event.session, (item) => item.sessionId)
        return {
          ...old,
          [host]: {
            ...entry,
            catalog: {
              ...base,
              sessions: nextSessions
            }
          }
        }
      })
    })
    return () => {
      unsubBot()
      unsubWs()
      unsubSession()
    }
  }, [])
  useEffect(() => {
    const allowed =
      connection && status?.enabled && (status.pairingVersion === 2 || status.pairingVersion === 3)
        ? status.peers.filter(connected)
        : []
    const retained = new Set(
      (connection && status?.enabled && (status.pairingVersion === 2 || status.pairingVersion === 3)
        ? status.peers
        : []
      )
        .filter((p) => connected(p) || retainedOffline(p))
        .map((p) => p.nodeId)
    )
    const current = requests.current
    const ids = new Set(allowed.map((p) => p.nodeId))
    for (const id of current.keys()) if (!ids.has(id)) current.delete(id)
    setItems((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => retained.has(id))))
    for (const p of allowed) {
      const id = p.nodeId
      const prev = current.get(id)
      if (prev) {
        prev.dirty = true
        continue
      }
      const r: { dirty: boolean; overlay: CatalogOverlay } = {
        dirty: false,
        overlay: { bots: new Map(), workspaces: new Map(), sessions: new Map() }
      }
      current.set(id, r)
      async function update() {
        do {
          r.dirty = false
          r.overlay = { bots: new Map(), workspaces: new Map(), sessions: new Map() }
          let entry: Entry
          try {
            const fetched = await readCatalog(p)
            entry = { catalog: mergeCatalogWithOverlay(fetched, r.overlay) }
          } catch (e) {
            entry = { error: message(e) }
          }
          if (current.get(id) !== r) return
          setItems((old) => ({ ...old, [id]: entry.error ? { ...old[id], error: entry.error } : entry }))
        } while (r.dirty)
        current.delete(id)
      }
      void update()
    }
  }, [status, connection, reconnectEpoch])
  const catalog = useMemo(() => {
    const hosts: PeerHost[] = []
    const bots: BotRecord[] = [],
      workspaces: WorkspaceInfo[] = [],
      sessions: SessionRecord[] = []
    for (const p of status?.enabled && connection ? status.peers : []) {
      if (!connected(p) && !retainedOffline(p)) continue
      const data = items[p.nodeId]?.catalog
      if (connected(p)) hosts.push({ id: p.nodeId, name: peerName(p) })
      if (data) {
        bots.push(...data.bots)
        workspaces.push(...data.workspaces)
        sessions.push(...data.sessions)
      }
    }
    const peerHosts = [...hosts]
    if (status?.enabled && connection) {
      for (const p of status.peers) {
        if (!p.online && !p.paused) peerHosts.push({ id: p.nodeId, name: peerName(p), offline: true })
      }
    }
    return { hosts, peerHosts, bots, workspaces, sessions }
  }, [items, status, connection])
  useEffect(() => {
    const incoming = catalog.sessions
    const store = useTerminalsStore.getState()
    const previous = store.sessions.filter((s) => resourceHost(s.sessionId))
    if (!incoming.length && !previous.length && !status) return
    const ids = new Set(incoming.map((s) => s.sessionId))
    const agents = useAgentsStore.getState()
    // Only a successful list or an explicit disconnect can confirm removal.
    if (status && connection)
      for (const id of Object.keys(agents.bySession)) {
        const host = resourceHost(id)
        if (!host || ids.has(id)) continue
        const peer = status.peers.find((p) => p.nodeId === host)
        if (
          !status.enabled ||
          !peer ||
          peer.paused ||
          (peer.online && (!peer.workbench || items[host]?.catalog))
        )
          agents.removeAgentSession(id)
      }
    useTerminalsStore.setState({
      sessions: [...store.sessions.filter((s) => !resourceHost(s.sessionId)), ...incoming]
    })
    agents.seedFromSessions(incoming)
  }, [catalog.sessions])
  return { ...catalog, items }
}

function catalogSummary(entry: Entry | undefined, t: ReturnType<typeof useT>) {
  const data = entry?.catalog
  if (!data) return entry?.error
  return t('nodes.catalog', { bots: data.bots.length, projects: data.workspaces.length })
}

export function NodeStatusMenu({
  status,
  items,
  connState = 'connected',
  compact = false,
  onOpenConnection
}: {
  status: NodeStatus
  items: Record<string, Entry>
  connState?: ConnectionSnapshot['state']
  compact?: boolean
  onOpenConnection: () => void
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
          aria-label={t('nodes.devices') + ' · ' + count}
          title={t('nodes.devices') + ' · ' + count}
        >
          <StatusIcon tone={triggerTone} pulse={triggerPulse}>
            <ServerIcon size={compact ? 17 : 15} aria-hidden />
          </StatusIcon>
          {!compact && <span>{count}</span>}
        </Button>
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
              {isPeerReadOnly(p) && (
                <Badge variant="neutral" data-testid="peer-readonly-badge">
                  {t('nodes.readonlyBadge')}
                </Badge>
              )}
              <span className="hb-node-grant">{connectionLabel(p, t)}</span>
              {connected(p) && <small>{catalogSummary(items[p.nodeId], t) ?? t('nodes.loading')}</small>}
            </div>
          )
        })}
        <div className="hb-node-connections__actions">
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
