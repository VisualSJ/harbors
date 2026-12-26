// @vitest-environment happy-dom
import { vi } from 'vitest'
import { ok, RPC_METHOD, type BotRecord, type SessionRecord, type WorkspaceInfo } from '@harbor/contracts'
import { sharedProtocolClient, type ConnectionSnapshot } from '../../../../frontend/protocol-client/index.js'

export const BOOT_1 = '11111111-1111-4111-8111-111111111111'
export const BOOT_2 = '22222222-2222-4222-8222-222222222222'

export const LOCAL_WS: WorkspaceInfo = {
  workspaceId: 'ws-local',
  repoPath: '/repo',
  path: '/repo',
  name: 'LocalRepo',
  branch: 'main',
  isMainWorktree: true,
  createdAtMs: 1
}

export const LOCAL_BOT: BotRecord = {
  botId: 'bot-local',
  name: 'LocalBot',
  purpose: 'Helper',
  agentKind: 'codex',
  homePath: '/bots/local',
  createdAtMs: 1,
  updatedAtMs: 1
}

export const LOCAL_SESSION: SessionRecord = {
  sessionId: 'sess-local',
  workspaceId: 'ws-local',
  cwd: '/repo',
  title: 'Chat 1',
  agentMode: 'structured',
  agentKind: 'codex',
  runtimeKind: 'structured',
  status: 'idle',
  cols: 80,
  rows: 24,
  createdAtMs: 1,
  updatedAtMs: 1
}

export function setupShellFixture() {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')

  let snapshot: ConnectionSnapshot = {
    state: 'disconnected',
    wsUrl: 'ws://127.0.0.1:4311/ws',
    error: null,
    serverInfo: null
  }
  const stateListeners = new Set<(snap: ConnectionSnapshot) => void>()

  const emitSnapshot = (next: ConnectionSnapshot) => {
    snapshot = next
    for (const listener of [...stateListeners]) listener(next)
  }

  vi.spyOn(sharedProtocolClient, 'getConfig').mockReturnValue({
    wsUrl: 'ws://127.0.0.1:4311/ws',
    token: 'test-token'
  })
  vi.spyOn(sharedProtocolClient, 'getConnectionSnapshot').mockImplementation(() => snapshot)
  vi.spyOn(sharedProtocolClient, 'onConnectionState').mockImplementation((listener) => {
    stateListeners.add(listener)
    listener(snapshot)
    return () => {
      stateListeners.delete(listener)
    }
  })
  vi.spyOn(sharedProtocolClient, 'onServerEvent').mockReturnValue(() => {})
  vi.spyOn(sharedProtocolClient, 'onPtyData').mockReturnValue(() => {})
  const connectSpy = vi.spyOn(sharedProtocolClient, 'connect').mockResolvedValue(ok(snapshot))
  const disconnectSpy = vi.spyOn(sharedProtocolClient, 'disconnect').mockImplementation(() => {
    emitSnapshot({ ...snapshot, state: 'disconnected', serverInfo: null })
  })
  const probeSpy = vi.spyOn(sharedProtocolClient, 'probe').mockResolvedValue(true)

  vi.spyOn(sharedProtocolClient, 'call').mockImplementation(async (method) => {
    if (method === RPC_METHOD.WORKSPACE_LIST) return ok([LOCAL_WS])
    if (method === RPC_METHOD.BOT_LIST) return ok([LOCAL_BOT])
    if (method === RPC_METHOD.SESSION_LIST) return ok([LOCAL_SESSION])
    if (method === RPC_METHOD.AGENT_CATALOG) return ok([])
    if (method === RPC_METHOD.AGENT_PLUGINS) {
      return ok({
        catalog: [],
        rejected: [],
        agentsDir: '',
        linkedDirs: [],
        hostApiVersion: 1,
        harborVersion: '0.1.0',
        canManageLocal: false
      })
    }
    if (method === 'node.status') {
      return ok({
        enabled: false,
        nodeId: 'local',
        name: 'Local',
        pairingVersion: 3,
        discovery: false,
        port: 4310,
        hosts: [],
        nearby: [],
        peers: []
      })
    }
    return ok({})
  })
  vi.spyOn(sharedProtocolClient, 'request').mockImplementation(async (method) => {
    if (method === 'hub.status') {
      return ok({
        allowLan: false,
        allowOfficial: false,
        officialOnline: false,
        pending: [],
        upstreams: []
      } as never)
    }
    return ok({ rows: [], codex: [], modelOptions: [] } as never)
  })

  return { emitSnapshot, connectSpy, disconnectSpy, probeSpy }
}
