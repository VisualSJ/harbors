import { useEffect, useState } from 'react'
import type {
  NodeInviteResult,
  NodeStatus,
  RequestParams,
  RequestResults
} from '@harbor/contracts'
import {
  addAuthorizedRelay,
  assertRelayAuthorized,
  authorizeLocalBrowser,
  cancelActiveHubPairing,
  consumePairFragmentFromLocation,
  getBrowserIdentityStorageInfo,
  isHubClient,
  isLanClient,
  isStandaloneRelayMode,
  lanAccess,
  listAuthorizedRelays,
  listStoredHubTargets,
  normalizeRelayWsUrl,
  onHubTargetsChanged,
  onRelayAllowlistChanged,
  removeAuthorizedRelay,
  removeStoredHubTarget,
  requestHubHostPicker,
  resolveHubEndpointConfig,
  saveStoredHubTarget,
  selectHubTarget,
  sharedProtocolClient as client,
  workbenchGrantKey,
  type ConnectOptions,
  type ConnectionSnapshot,
  type StoredTargetBinding
} from '../../protocol-client/index.js'
import { watchLanAccess, type PairingState } from './lan-connection.js'

export {
  addAuthorizedRelay,
  assertRelayAuthorized,
  authorizeLocalBrowser,
  cancelActiveHubPairing,
  consumePairFragmentFromLocation,
  getBrowserIdentityStorageInfo,
  isHubClient,
  isLanClient,
  isStandaloneRelayMode,
  lanAccess,
  listAuthorizedRelays,
  listStoredHubTargets,
  normalizeRelayWsUrl,
  onHubTargetsChanged,
  onRelayAllowlistChanged,
  removeAuthorizedRelay,
  removeStoredHubTarget,
  requestHubHostPicker,
  resolveHubEndpointConfig,
  saveStoredHubTarget,
  selectHubTarget,
  workbenchGrantKey,
  type ConnectionSnapshot,
  type StoredTargetBinding
}

export const connectionService = {
  connect: (options?: ConnectOptions) => client.connect(options),
  disconnect: () => client.disconnect(),
  probe: (timeoutMs = 5000) => client.probe(timeoutMs),
  getConnectionSnapshot: () => client.getConnectionSnapshot(),
  onConnectionState: (listener: (snapshot: ConnectionSnapshot) => void) =>
    client.onConnectionState(listener),
  watchAccess: (
    update: (state: PairingState) => void,
    clear: () => void
  ) => watchLanAccess(client, lanAccess, update, clear, () => {
    if (!isHubClient()) return false
    const endpoint = resolveHubEndpointConfig()
    return !endpoint.inviteId && listStoredHubTargets().some(target =>
      target.nodeId === endpoint.targetNodeId && target.hubWsUrl === endpoint.hubWsUrl)
  }),
  autostart: (action: 'status' | 'enable' | 'disable', host = '') =>
    host
      ? client.callHost<RequestResults['daemon.autostart']>(host, 'daemon.autostart', { action })
      : client.request('daemon.autostart', { action }),
  hubStatus: (host = '') =>
    host
      ? client.callHost<RequestResults['hub.status']>(host, 'hub.status', {})
      : client.request('hub.status', {}),
  hubManage: (input: RequestParams<'hub.manage'>, host = '') =>
    host
      ? client.callHost<RequestResults['hub.manage']>(host, 'hub.manage', input)
      : client.request('hub.manage', input),
  onHubChanged: (refresh: () => void, host = '') =>
    client.onServerEvent((event) => {
      if (
        (!host && event.kind === 'hub') ||
        (host &&
          event.kind === 'node' &&
          event.payload.host === host &&
          (!event.payload.topic || event.payload.topic === 'settings'))
      ) {
        refresh()
      }
    }),
  nodeStatus: (host = '') =>
    host
      ? client.callHost<NodeStatus>(host, 'node.status')
      : client.call<NodeStatus>('node.status'),
  nodeManage: (params: Record<string, unknown>, host = '') =>
    host
      ? client.callHost<NodeStatus | NodeInviteResult | string>(host, 'node.manage', params)
      : client.call<NodeStatus | NodeInviteResult | string>('node.manage', params),
  renameDevice: (peerNodeId: string, name: string) =>
    client.callHost(peerNodeId, 'device.rename', { name }),
  onNodeCatalogInvalidated: (listener: () => void) =>
    client.onServerEvent((event) => {
      if (event.kind === 'hub') listener()
      if (event.kind === 'node' && (!event.payload.topic || event.payload.topic === 'catalog')) {
        listener()
      }
    })
}

export function useConnectionSnapshot(): ConnectionSnapshot {
  const [snapshot, setSnapshot] = useState<ConnectionSnapshot>(() =>
    client.getConnectionSnapshot()
  )
  useEffect(() => client.onConnectionState(setSnapshot), [])
  return snapshot
}

export function useSavedHubTargets() {
  const hubRemote = isHubClient()
  const [, bump] = useState(0)
  useEffect(() => {
    if (!hubRemote) return
    return onHubTargetsChanged(() => bump((n) => n + 1))
  }, [hubRemote])

  const targets: readonly StoredTargetBinding[] = hubRemote ? listStoredHubTargets() : []
  const currentNodeId: string | null = hubRemote ? resolveHubEndpointConfig().targetNodeId : null

  return {
    hubRemote,
    targets,
    currentNodeId,
    selectHost: (nodeId: string) => selectHubTarget(nodeId),
    switchHost: () => requestHubHostPicker(),
    forgetHost: (nodeId: string) => removeStoredHubTarget(nodeId),
    saveTarget: (target: StoredTargetBinding) => saveStoredHubTarget(target)
  }
}
