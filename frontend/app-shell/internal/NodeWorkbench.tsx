import { useEffect, useMemo, useRef, useState } from 'react'
import {
  hostKey,
  resourceHost,
  type NodeStatus,
  type AgentCatalogEntry,
  type AgentModelOptions,
  type SessionRecord,
  type BotRecord,
  type WorkspaceInfo
} from '@harbor/contracts'
import { sharedProtocolClient as client } from '../../protocol-client/index.js'
import { useTerminalsStore } from '../../state-terminals/index.js'
import { useAgentsStore } from '../../state-agents/index.js'
import { Button, StatusDot, StatusIcon, ServerIcon, Popover, useT } from '../../design-system/index.js'
import { connected, connectionLabel, short, message } from './Nodes.js'
import type { TaskHost } from '../../plugin-api/index.js'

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
  return p.alias || short(p.nodeId)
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
        resourceHost(b.botId) !== id || resourceHost(b.mainSessionId) !== id || typeof b.name !== 'string'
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

export function useNodeCatalog(status: NodeStatus | undefined, connection: string) {
  const [items, setItems] = useState<Record<string, Entry>>({})
  const requests = useRef(new Map<string, { dirty: boolean }>())
  useEffect(() => {
    setItems({})
    requests.current.clear()
    return () => requests.current.clear()
  }, [connection])
  useEffect(() => {
    const allowed =
      connection && status?.enabled && status.pairingVersion === 2 ? status.peers.filter(connected) : []
    const current = requests.current
    const ids = new Set(allowed.map((p) => p.nodeId))
    for (const id of current.keys()) if (!ids.has(id)) current.delete(id)
    setItems((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => ids.has(id))))
    for (const p of allowed) {
      const id = p.nodeId
      const prev = current.get(id)
      if (prev) {
        prev.dirty = true
        continue
      }
      const r = { dirty: false }
      current.set(id, r)
      async function update() {
        do {
          r.dirty = false
          let entry: Entry
          try {
            entry = { catalog: await readCatalog(p) }
          } catch (e) {
            entry = { error: message(e) }
          }
          if (current.get(id) !== r) return
          setItems((old) => ({ ...old, [id]: entry }))
        } while (r.dirty)
        current.delete(id)
      }
      void update()
    }
  }, [status, connection])
  const catalog = useMemo(() => {
    const hosts: TaskHost[] = []
    const bots: BotRecord[] = [],
      workspaces: WorkspaceInfo[] = [],
      sessions: SessionRecord[] = []
    for (const p of status?.enabled && connection ? status.peers : []) {
      if (!connected(p)) continue
      const data = items[p.nodeId]?.catalog
      hosts.push({ id: p.nodeId, name: peerName(p) })
      if (data) {
        bots.push(...data.bots)
        workspaces.push(...data.workspaces)
        sessions.push(...data.sessions)
      }
    }
    return { hosts, bots, workspaces, sessions }
  }, [items, status, connection])
  useEffect(() => {
    const incoming = catalog.sessions
    const store = useTerminalsStore.getState()
    const previous = store.sessions.filter((s) => resourceHost(s.sessionId))
    if (!incoming.length && !previous.length) return
    const ids = new Set(incoming.map((s) => s.sessionId))
    const agents = useAgentsStore.getState()
    for (const s of previous) if (!ids.has(s.sessionId)) agents.removeAgentSession(s.sessionId)
    useTerminalsStore.setState({
      sessions: [...store.sessions.filter((s) => !resourceHost(s.sessionId)), ...incoming]
    })
    agents.seedFromSessions(incoming)
  }, [catalog.sessions])
  return { ...catalog, items }
}

export function useHostCatalog(
  host: string,
  local: readonly AgentCatalogEntry[],
  models?: AgentModelOptions[]
) {
  const [result, setResult] = useState<{
    host: string
    entries: AgentCatalogEntry[]
    models?: AgentModelOptions[]
    error?: string
  }>()
  useEffect(() => {
    if (!host) return
    let current = true
    void Promise.all([
      client.callHost<AgentCatalogEntry[]>(host, 'agent.catalog'),
      client.callHost<AgentModelOptions[]>(host, 'agent.models')
    ]).then(([r, m]) => {
      if (current)
        setResult(
          r.ok
            ? { host, entries: r.value, models: m.ok ? m.value : [] }
            : { host, entries: [], error: r.error.message }
        )
    })
    return () => {
      current = false
    }
  }, [host])
  return !host ? { entries: local, models } : result?.host === host ? result : { entries: [], models: [] }
}

function catalogSummary(entry?: Entry) {
  const data = entry?.catalog
  if (!data) return entry?.error
  return data.bots.length + ' 个 Bot · ' + data.workspaces.length + ' 个项目'
}

export function NodeStatusMenu({
  status,
  items,
  onManageNodes,
  onOpenConnection
}: {
  status: NodeStatus
  items: Record<string, Entry>
  onManageNodes: () => void
  onOpenConnection: () => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const online = status.peers.filter(connected).length + 1
  const count = t('nodes.onlineCount', { count: online })
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="end"
      side="top"
      className="hb-node-status"
      trigger={
        <Button
          variant="ghost"
          size="sm"
          className="hb-topbar__icon-btn"
          aria-label={t('nodes.devices') + ' · ' + count}
          title={t('nodes.devices')}
        >
          <StatusIcon tone="idle">
            <ServerIcon size={15} aria-hidden />
          </StatusIcon>
          <span>{count}</span>
        </Button>
      }
    >
      <div className="hb-node-connections">
        <strong>{t('nodes.devices')}</strong>
        <div>
          <StatusDot tone="idle" />
          {t('sidebar.localHost')}
          <span className="hb-node-grant">{t('conn.connected')}</span>
        </div>
        {status.peers.map((p) => (
          <div key={p.nodeId}>
            <StatusDot tone={connected(p) ? 'idle' : 'muted'} />
            {peerName(p)}
            <span className="hb-node-grant">{connectionLabel(p)}</span>
            {connected(p) && <small>{catalogSummary(items[p.nodeId]) ?? '正在读取…'}</small>}
          </div>
        ))}
        <div className="hb-node-connections__actions">
          <Button
            size="sm"
            onClick={() => {
              setOpen(false)
              onManageNodes()
            }}
          >
            {t('nodes.manage')}
          </Button>
          <Button
            size="sm"
            onClick={() => {
              setOpen(false)
              onOpenConnection()
            }}
          >
            {t('conn.settings')}
          </Button>
        </div>
      </div>
    </Popover>
  )
}
