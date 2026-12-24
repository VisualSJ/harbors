import { useSyncExternalStore } from 'react'
import { isLanClient, sharedProtocolClient, type ConnectionSnapshot } from '../../protocol-client/index.js'
import type { ConnectionPeerHost, NodeCatalogEntry, NodesController } from './nodes.js'

export interface ConnectionRuntimeSnapshot {
  readonly conn: ConnectionSnapshot
  readonly remote: boolean
  readonly canManageLan: boolean
  readonly multiHost: boolean
  readonly connectionKey: string
  readonly localName: string
  readonly writableHosts: readonly ConnectionPeerHost[]
  readonly nodes: NodesController | null
  readonly catalogItems: Readonly<Record<string, NodeCatalogEntry>>
}

function createInitialRuntimeSnapshot(): ConnectionRuntimeSnapshot {
  const conn = sharedProtocolClient.getConnectionSnapshot()
  const remote = isLanClient()
  return {
    conn,
    remote,
    canManageLan: conn.serverInfo?.canManageLan === true,
    multiHost: remote && conn.serverInfo?.multiHost === true,
    connectionKey: '',
    localName: 'Local',
    writableHosts: [],
    nodes: null,
    catalogItems: {}
  }
}

let currentSnapshot: ConnectionRuntimeSnapshot = createInitialRuntimeSnapshot()
const listeners = new Set<() => void>()

function subscribeRuntime(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getRuntimeSnapshot(): ConnectionRuntimeSnapshot {
  return currentSnapshot
}

export function publishConnectionRuntime(next: ConnectionRuntimeSnapshot): void {
  if (
    currentSnapshot.conn === next.conn &&
    currentSnapshot.remote === next.remote &&
    currentSnapshot.canManageLan === next.canManageLan &&
    currentSnapshot.multiHost === next.multiHost &&
    currentSnapshot.connectionKey === next.connectionKey &&
    currentSnapshot.localName === next.localName &&
    currentSnapshot.writableHosts === next.writableHosts &&
    currentSnapshot.nodes === next.nodes &&
    currentSnapshot.catalogItems === next.catalogItems
  ) {
    return
  }
  currentSnapshot = next
  for (const listener of [...listeners]) {
    listener()
  }
}

export function resetConnectionRuntime(): void {
  currentSnapshot = createInitialRuntimeSnapshot()
  for (const listener of [...listeners]) {
    listener()
  }
}

export function useConnectionRuntime(): ConnectionRuntimeSnapshot {
  return useSyncExternalStore(subscribeRuntime, getRuntimeSnapshot, getRuntimeSnapshot)
}

export function useWritableHostOptions(): readonly { readonly id: string; readonly name: string }[] {
  const { localName, writableHosts } = useConnectionRuntime()
  return [{ id: '', name: localName }, ...writableHosts.map((h) => ({ id: h.id, name: h.name }))]
}
