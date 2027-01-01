import { createContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  hostKey,
  resourceHost,
  type BotRecord,
  type NodeStatus,
  type SessionRecord,
  type WorkspaceInfo
} from '@harbor/contracts'
import { foreground, onWake, sharedProtocolClient as client } from '../../protocol-client/index.js'
import { connectionService } from './rpc.js'

export type NodePeer = NodeStatus['peers'][number]

export interface ConnectionPeerHost {
  readonly id: string
  readonly name: string
  readonly offline?: boolean
}

export interface NodeCatalog {
  bots: BotRecord[]
  workspaces: WorkspaceInfo[]
  sessions: SessionRecord[]
}

export interface NodeCatalogEntry {
  readonly settled?: Partial<Record<keyof NodeCatalog, 'ready' | 'failed'>>
  readonly failures?: Partial<Record<keyof NodeCatalog, string>>
  readonly retry?: () => void
  readonly catalog?: NodeCatalog
  readonly error?: string
}

export interface NodeCatalogOverlay {
  readonly bots: Map<string, BotRecord>
  readonly workspaces: Map<string, WorkspaceInfo>
  readonly sessions: Map<string, SessionRecord | null>
}

export type NodeCatalogSessionOverlayEvent =
  | { readonly type: 'upsert'; readonly session: SessionRecord }
  | { readonly type: 'remove'; readonly sessionId: string }

export interface NodeCatalogBridge {
  readonly subscribeBotUpdated?: (listener: (bot: BotRecord) => void) => () => void
  readonly subscribeWorkspaceUpdated?: (listener: (workspace: WorkspaceInfo) => void) => () => void
  readonly subscribeSessionEvent?: (
    listener: (event: NodeCatalogSessionOverlayEvent) => void
  ) => () => void
  readonly onSessionsChanged?: (
    incoming: readonly SessionRecord[],
    context: {
      readonly status: NodeStatus | undefined
      readonly connection: string
      readonly items: Readonly<Record<string, NodeCatalogEntry>>
    }
  ) => void
}

export function connected(p: NodePeer): boolean {
  const isOnline = p.linkState ? p.linkState === 'connected' : p.online
  return isOnline && !p.paused && p.supportsControl && p.workbench === true
}

export function retainedOffline(p: NodePeer): boolean {
  return !p.online && !p.paused && p.workbench === true
}

export function peerName(p: NodePeer): string {
  return p.name || p.alias || '远程设备'
}

export const short = (id: string) => id.slice(0, 12)

export function defaultHostStorageKey(nodeId: string): string {
  return 'harbor.defaultHost.' + nodeId
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Device request failed'
}

export function useNodes(connection: string, reconnectEpoch = 0, targetHost = '') {
  // Do not expose the previous host for one render while the connection effect resets.
  const [snapshot, setSnapshot] = useState<{ connection: string; targetHost: string; value: NodeStatus }>()
  const status = snapshot?.connection === connection && snapshot.targetHost === targetHost ? snapshot.value : undefined
  const setStatus = (value?: NodeStatus) => setSnapshot(value && { connection, targetHost, value })
  const [error, setError] = useState('')
  const [refresh, reload] = useState(0)
  const [connState, setConnState] = useState(() => client.getConnectionSnapshot().state)

  useEffect(() => client.onConnectionState((snap) => setConnState(snap.state)), [])

  useEffect(() => {
    setStatus(undefined)
    setError('')
  }, [connection])

  const isConnected = connState === 'connected'

  useEffect(() => {
    if (!connection || !isConnected) return
    let disposed = false
    let dirty = true
    let running = false
    let woke = false

    let timer: ReturnType<typeof setTimeout> | undefined
    async function update() {
      if (!foreground() || disposed || running || client.getConnectionSnapshot().state !== 'connected') return
      running = true
      dirty = false
      try {
        const result = await connectionService.nodeStatus(targetHost)
        if (!result.ok) throw Error(result.error.message)
        if (!disposed) {
          setStatus(result.value)
          setError('')
        }
      } catch (e) {
        if (woke) dirty = true
        if (!disposed && client.getConnectionSnapshot().state === 'connected') {
          // Do not keep serving stale "N online" counts when node.status fails.
          setStatus(undefined)
          setError(errorMessage(e))
        }
      } finally {
        running = false
        woke = false
        if (dirty && timer === undefined) void update()
      }
    }

    void update()
    const off = connectionService.onNodeCatalogInvalidated(() => {
      dirty = true
      if (timer === undefined) timer = setTimeout(() => {
        timer = undefined
        if (dirty) void update()
      }, 500)
    })
    const stopWake = onWake(() => { if (running) woke = true; else void update() }, () => client.getConnectionSnapshot().state === 'connected')
    const calibration = setInterval(() => void update(), 120_000)
    return () => {
      disposed = true
      off()
      stopWake()
      clearTimeout(timer)
      clearInterval(calibration)
    }
  }, [connection, isConnected, refresh, reconnectEpoch, targetHost])

  return {
    targetHost,
    status: connection && !error ? status : undefined,
    error,
    linkState: !connection
      ? ('disabled' as const)
      : error || status?.linkState === 'unknown'
        ? ('unknown' as const)
        : (status?.linkState ?? 'unknown'),
    preferred: status?.enabled
      ? (status.defaultHost ?? localStorage.getItem(defaultHostStorageKey(status.nodeId)) ?? '')
      : '',
    changed: (next: NodeStatus) => {
      setStatus(next)
      setError('')
      reload((n) => n + 1)
    }
  }
}

export type NodesController = ReturnType<typeof useNodes>
export const NodesContext = createContext<NodesController | null>(null)

const methods = {
  bots: 'bot.list',
  workspaces: 'workspace.list',
  sessions: 'session.list'
} as const
type Part = keyof NodeCatalog
const parts = Object.keys(methods) as Part[]

function validRow(host: string, key: Part, row: unknown): boolean {
  if (!row || typeof row !== 'object') return false
  const value = row as Record<string, unknown>
  const scoped = (id: unknown) => typeof id === 'string' && resourceHost(id) === host && id.length > host.length + 2
  if (key === 'sessions') return scoped(value.sessionId) && scoped(value.workspaceId)
  return typeof value.name === 'string' && scoped(key === 'bots' ? value.botId : value.workspaceId)
}

async function readPart(host: string, key: Part) {
  const response = await client.callHost<unknown>(host, methods[key],
    key === 'sessions' ? { includeArchived: true } : undefined)
  if (!response.ok) return { failure: response.error.code }
  if (!Array.isArray(response.value)) return { failure: 'INVALID_RESPONSE' }
  const rows = response.value.filter(row => validRow(host, key, row))
  const rejected = response.value.length - rows.length
  const failure = rejected ? `INVALID_ROWS (${rejected}/${response.value.length})` : undefined
  if (failure && !rows.length) return { failure }
  const data = key === 'workspaces'
    ? rows.filter(w => w.workspaceId !== hostKey(host, '__harbor_bots__'))
    : rows
  return { failure, data }
}

function upsertById<T>(list: readonly T[], item: T, getId: (value: T) => string): T[] {
  const id = getId(item)
  const index = list.findIndex((existing) => getId(existing) === id)
  if (index === -1) return [...list, item]
  return list.map((existing, idx) => (idx === index ? item : existing))
}

export function mergeCatalogWithOverlay(
  catalog: NodeCatalog,
  overlay: NodeCatalogOverlay
): NodeCatalog {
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

export function useNodeCatalog(
  status: NodeStatus | undefined,
  connection: string,
  reconnectEpoch = 0,
  bridge?: NodeCatalogBridge
) {
  const [retry, setRetry] = useState<{ host: string }>()
  const [items, setItems] = useState<Record<string, NodeCatalogEntry>>({})
  const bridgeRef = useRef(bridge)
  bridgeRef.current = bridge
  const lastRefresh = useRef({ status, connection, reconnectEpoch, retry })
  const requests = useRef(
    new Map<
      string,
      {
        dirty: boolean
        overlay: NodeCatalogOverlay
      }
    >()
  )

  useEffect(() => {
    setItems({})
    requests.current.clear()
    return () => requests.current.clear()
  }, [connection])

  useEffect(() => {
    const currentBridge = bridgeRef.current
    const unsubBot = currentBridge?.subscribeBotUpdated?.((bot) => {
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
    const unsubWs = currentBridge?.subscribeWorkspaceUpdated?.((workspace) => {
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
    const unsubSession = currentBridge?.subscribeSessionEvent?.((event) => {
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
      unsubBot?.()
      unsubWs?.()
      unsubSession?.()
    }
  }, [
    bridge?.subscribeBotUpdated,
    bridge?.subscribeWorkspaceUpdated,
    bridge?.subscribeSessionEvent
  ])

  useEffect(() => {
    const allowed =
      connection && status?.enabled && status.pairingVersion === 3
        ? status.peers.filter(connected)
        : []
    const retained = new Set(
      (connection && status?.enabled && status.pairingVersion === 3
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
    const prevRefresh = lastRefresh.current
    lastRefresh.current = { status, connection, reconnectEpoch, retry }
    const single = prevRefresh.retry !== retry && prevRefresh.status === status &&
      prevRefresh.connection === connection && prevRefresh.reconnectEpoch === reconnectEpoch
    for (const p of allowed) {
      const id = p.nodeId
      if (single && retry?.host !== id) continue
      const prev = current.get(id)
      if (prev) {
        prev.dirty = true
        continue
      }
      const r = {
        dirty: false,
        overlay: { bots: new Map(), workspaces: new Map(), sessions: new Map() }
      }
      current.set(id, r)
      async function update() {
        do {
          r.dirty = false
          const overlay = { bots: new Map(), workspaces: new Map(), sessions: new Map() }
          r.overlay = overlay
          // Publish each resource immediately. Only refresh coalescing waits for all three.
          await Promise.all(parts.map(async key => {
            const result = await readPart(id, key).catch(() => ({ failure: 'UNAVAILABLE', data: undefined }))
            if (current.get(id) !== r) return
            setItems(old => {
              const entry = old[id]
              const settled = { ...entry?.settled, [key]: result.failure ? 'failed' : 'ready' } as const
              const failures = { ...entry?.failures, [key]: result.failure }
              const error = parts.filter(k => failures[k]).map(k => methods[k] + ' ' + failures[k]).join(', ')
              const base = entry?.catalog ?? { bots: [], workspaces: [], sessions: [] }
              const data = result.failure === 'UNAUTHORIZED' ? [] : result.data
              const catalog = data
                ? mergeCatalogWithOverlay({ ...base, [key]: data }, result.failure === 'UNAUTHORIZED'
                  ? { bots: new Map(), workspaces: new Map(), sessions: new Map() } : overlay)
                : entry?.catalog
              return { ...old, [id]: { catalog, settled, failures, error: error || undefined,
                retry: () => setRetry({ host: id }) } }
            })
          }))
          if (current.get(id) !== r) return
        } while (r.dirty)
        current.delete(id)
      }
      void update()
    }
  }, [status, connection, reconnectEpoch, retry])

  // One short retry per peer and status snapshot. Further attempts follow node status refreshes.
  const retried = useRef(new Set<string>())
  useEffect(() => { retried.current.clear() }, [status, connection, reconnectEpoch])
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = []
    for (const peer of status?.peers ?? []) {
      const entry = items[peer.nodeId]
      if (!connected(peer) || retried.current.has(peer.nodeId) || !entry?.retry ||
          !Object.values(entry.failures ?? {}).some(code => code === 'TIMEOUT' || code === 'UNAVAILABLE')) continue
      timers.push(setTimeout(() => {
        retried.current.add(peer.nodeId)
        entry.retry?.()
      }, 3000))
    }
    return () => timers.forEach(timer => clearTimeout(timer))
  }, [items, status, connection, reconnectEpoch])

  const catalog = useMemo(() => {
    const hosts: ConnectionPeerHost[] = []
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
    bridgeRef.current?.onSessionsChanged?.(catalog.sessions, { status, connection, items })
  }, [catalog.sessions])

  return { ...catalog, items }
}
