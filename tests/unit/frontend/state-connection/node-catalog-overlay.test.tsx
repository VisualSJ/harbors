// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  hostKey,
  ok,
  resourceHost,
  type BotRecord,
  type NodeStatus,
  type SessionRecord,
  type WorkspaceInfo
} from '@harbor/contracts'
import {
  mergeCatalogWithOverlay,
  useNodeCatalog,
  useNodes,
  type NodeCatalogBridge
} from '../../../../frontend/state-connection/index.js'
import { sharedProtocolClient as client } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { subscribeRemoteBotUpdated, useBotsStore } from '../../../../frontend/state-bots/index.js'
import { subscribeRemoteSessionEvent, useTerminalsStore } from '../../../../frontend/state-terminals/index.js'
import { subscribeRemoteWorkspaceUpdated, useWorkspacesStore } from '../../../../frontend/state-workspaces/index.js'

const PEER_ID = 'a'.repeat(64)

const makePeerStatus = (): NodeStatus => ({
  enabled: true,
  nodeId: 'local-node',
  name: 'Local',
  pairingVersion: 3,
  discovery: false,
  port: 4310,
  hosts: [],
  nearby: [],
  peers: [
    {
      nodeId: PEER_ID,
      name: 'Remote Mac',
      online: true,
      paused: false,
      workbench: true,
      supportsControl: true
    }
  ]
})

const remoteBot: BotRecord = {
  botId: hostKey(PEER_ID, 'bot_remote_1'),
  name: 'Remote Bot',
  purpose: 'Assist',
  agentKind: 'codex',
  homePath: '/srv/bot',
  createdAtMs: 1_000,
  updatedAtMs: 1_000
}

const remoteWorkspace: WorkspaceInfo = {
  workspaceId: hostKey(PEER_ID, 'ws_remote_1'),
  name: 'Remote Repo',
  path: '/srv/remote-repo',
  repoPath: '/srv/remote-repo',
  branch: 'main',
  isMainWorktree: true,
  createdAtMs: 1_000
}

const remoteSession: SessionRecord = {
  sessionId: hostKey(PEER_ID, 'sess_remote_new'),
  workspaceId: hostKey(PEER_ID, '__harbor_bots__'),
  botId: remoteBot.botId,
  cwd: '/srv/bot',
  title: 'Fresh Remote Chat',
  agentKind: 'codex',
  agentMode: 'structured',
  runtimeKind: 'structured',
  sessionKind: 'agent',
  status: 'idle',
  cols: 80,
  rows: 24,
  createdAtMs: 2_000,
  updatedAtMs: 2_000
}

afterEach(() => {
  useAgentsStore.getState().reset()
  useTerminalsStore.getState().reset()
  useBotsStore.getState().reset()
  useWorkspacesStore.getState().reset()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const bridge: NodeCatalogBridge = {
  subscribeBotUpdated: subscribeRemoteBotUpdated,
  subscribeWorkspaceUpdated: subscribeRemoteWorkspaceUpdated,
  subscribeSessionEvent: subscribeRemoteSessionEvent,
  onSessionsChanged: (incoming) => {
    const store = useTerminalsStore.getState()
    useTerminalsStore.setState({
      sessions: [...store.sessions.filter((s) => !resourceHost(s.sessionId)), ...incoming]
    })
    useAgentsStore.getState().seedFromSessions(incoming)
  }
}

describe('state-connection catalog overlay anti-rollback & remote optimistic upsert', () => {
  it('merges optimistic overlay on top of stale catalog snapshots without dropping new remote entities', () => {
    const merged = mergeCatalogWithOverlay(
      { bots: [], workspaces: [], sessions: [] },
      {
        bots: new Map([[remoteBot.botId, remoteBot]]),
        workspaces: new Map([[remoteWorkspace.workspaceId, remoteWorkspace]]),
        sessions: new Map([[remoteSession.sessionId, remoteSession]])
      }
    )
    expect(merged.bots).toEqual([remoteBot])
    expect(merged.workspaces).toEqual([remoteWorkspace])
    expect(merged.sessions).toEqual([remoteSession])

    const afterRemove = mergeCatalogWithOverlay(merged, {
      bots: new Map(),
      workspaces: new Map(),
      sessions: new Map([[remoteSession.sessionId, null]])
    })
    expect(afterRemove.sessions).toEqual([])
  })

  it('preserves optimistically created remote bot, workspace, and session when an in-flight readCatalog resolves stale', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const connectedSnap = { state: 'connected' as const, wsUrl: '', error: null, serverInfo: null }
    vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue(connectedSnap)

    let resolveSessionList!: (res: ReturnType<typeof ok<SessionRecord[]>>) => void
    vi.spyOn(client, 'callHost').mockImplementation(async (_host, method) => {
      if (method === 'bot.list') return ok([])
      if (method === 'workspace.list') return ok([])
      if (method === 'session.list') {
        return new Promise((resolve) => {
          resolveSessionList = resolve
        })
      }
      if (method === 'bot.create') return ok(remoteBot)
      if (method === 'workspace.create') return ok(remoteWorkspace)
      return ok({})
    })

    let latestCatalog!: ReturnType<typeof useNodeCatalog>
    const status = makePeerStatus()

    function Harness() {
      latestCatalog = useNodeCatalog(status, 'conn-1', 0, bridge)
      return null
    }

    const root = createRoot(document.body.appendChild(document.createElement('div')))
    try {
      await act(async () => root.render(<Harness />))
      expect(typeof resolveSessionList).toBe('function')

      // While initial readCatalog is in flight, create remote bot, remote workspace, and remote session
      await act(async () => {
        const bot = await useBotsStore.getState().createBot({
          host: PEER_ID,
          name: 'Remote Bot',
          agentKind: 'codex'
        })
        expect(bot?.botId).toBe(remoteBot.botId)

        const ws = await useWorkspacesStore.getState().createWorkspace({
          host: PEER_ID,
          repoPath: '/srv/remote-repo',
          name: 'Remote Repo'
        })
        expect(ws?.workspaceId).toBe(remoteWorkspace.workspaceId)

        useTerminalsStore.getState().applySessionEvent({ type: 'session.created', session: remoteSession })
      })

      // Optimistically visible immediately before stale readCatalog finishes
      expect(latestCatalog.bots.map((b) => b.botId)).toContain(remoteBot.botId)
      expect(latestCatalog.workspaces.map((w) => w.workspaceId)).toContain(remoteWorkspace.workspaceId)
      expect(latestCatalog.sessions.map((s) => s.sessionId)).toContain(remoteSession.sessionId)

      // Now stale readCatalog resolves with empty lists -> overlay prevents rollback!
      await act(async () => {
        resolveSessionList(ok([]))
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(latestCatalog.bots.map((b) => b.botId)).toContain(remoteBot.botId)
      expect(latestCatalog.workspaces.map((w) => w.workspaceId)).toContain(remoteWorkspace.workspaceId)
      expect(latestCatalog.sessions.map((s) => s.sessionId)).toContain(remoteSession.sessionId)
      expect(useTerminalsStore.getState().sessions.map((s) => s.sessionId)).toContain(remoteSession.sessionId)
    } finally {
      act(() => root.unmount())
    }
  })
})

it('keeps remote projects and sessions when the optional Bot catalog fails', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(client, 'getConnectionSnapshot').mockReturnValue({
    state: 'connected', wsUrl: '', error: null, serverInfo: null
  })
  const session = { ...remoteSession, workspaceId: remoteWorkspace.workspaceId, botId: undefined }
  vi.spyOn(client, 'callHost').mockImplementation(async (_, method) => {
    if (method === 'bot.list') throw Error('Bot disabled')
    return ok(method === 'workspace.list' ? [remoteWorkspace] : [session])
  })
  const status = makePeerStatus()
  let latest!: ReturnType<typeof useNodeCatalog>
  function Harness() {
    latest = useNodeCatalog(status, 'conn', 0, bridge)
    return null
  }
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  try {
    await act(async () => root.render(<Harness />))
    expect(latest.bots).toEqual([])
    expect(latest.workspaces).toEqual([remoteWorkspace])
    expect(latest.sessions).toEqual([session])
  } finally {
    act(() => root.unmount())
  }
})

it.each(['workspace.list', 'session.list'])('isolates %s failure and recovers on refresh', async failed => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let fail = true
  vi.spyOn(client, 'callHost').mockImplementation(async (_, method) => {
    if (fail && method === failed) throw Error('timeout')
    return ok(method === 'bot.list' ? [remoteBot] : method === 'workspace.list' ? [remoteWorkspace] : [remoteSession])
  })
  let latest!: ReturnType<typeof useNodeCatalog>
  function Harness({ status }: {status: NodeStatus}) {
    latest = useNodeCatalog(status, 'conn')
    return null
  }
  const root = createRoot(document.createElement('div'))
  const refresh = () => act(async () => root.render(<Harness status={makePeerStatus()} />))
  try {
    await refresh()
    expect(latest.hosts[0]?.id).toBe(PEER_ID)
    expect(latest.bots).toEqual([remoteBot])
    expect(latest.workspaces).toEqual(failed === 'workspace.list' ? [] : [remoteWorkspace])
    expect(latest.sessions).toEqual(failed === 'session.list' ? [] : [remoteSession])
    expect(latest.items[PEER_ID]?.error).toContain(failed)
    fail = false
    await refresh()
    expect(latest.items[PEER_ID]?.error).toBeFalsy()
    fail = true
    await refresh()
    expect(latest.sessions).toEqual([remoteSession])
    expect(latest.workspaces).toEqual([remoteWorkspace])
    expect(latest.bots).toEqual([remoteBot])
  } finally {
    act(() => root.unmount())
  }
})

it('publishes healthy rows before slow sessions, isolates bad IDs and rejects late replies after revocation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  let complete!: () => void
  vi.spyOn(client, 'callHost').mockImplementation(async (_, method) => {
    if (method === 'session.list') {
      await new Promise<void>(resolve => { complete = resolve })
      return ok([remoteSession])
    }
    if (method === 'bot.list') return ok([remoteBot])
    return ok([remoteWorkspace, null, { ...remoteWorkspace, workspaceId: hostKey('b'.repeat(64), 'foreign') }])
  })
  let latest!: ReturnType<typeof useNodeCatalog>
  function Harness({ status }: {status: NodeStatus}) {
    latest = useNodeCatalog(status, 'conn')
    return null
  }
  const root = createRoot(document.createElement('div'))
  try {
    await act(async () => root.render(<Harness status={makePeerStatus()} />))
    expect(latest.workspaces).toEqual([remoteWorkspace])
    expect(latest.bots).toEqual([remoteBot])
    expect(latest.items[PEER_ID]?.error).toContain('INVALID_ROWS (2/3)')
    await act(async () => root.render(<Harness status={{ ...makePeerStatus(), peers: [] }} />))
    await act(async () => complete())
    expect(latest.items).toEqual({})
    expect(latest.sessions).toEqual([])
  } finally {
    act(() => root.unmount())
  }
})

it('automatically recovers a transient read once without a status event', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const status = makePeerStatus()
  let attempts = 0
  vi.spyOn(client, 'callHost').mockImplementation(async (_, method) => {
    if (method !== 'session.list') return ok([])
    if (++attempts === 1) throw Error('timeout')
    return ok([remoteSession, { ...remoteSession, workspaceId: '' }])
  })
  let latest!: ReturnType<typeof useNodeCatalog>
  function Harness() {
    latest = useNodeCatalog(status, 'conn')
    return null
  }
  const root = createRoot(document.createElement('div'))
  try {
    await act(async () => root.render(<Harness />))
    expect(latest.sessions).toEqual([])
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(latest.sessions).toEqual([remoteSession])
    expect(latest.items[PEER_ID]?.error).toContain('INVALID_ROWS')
    await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
    expect(attempts).toBe(2)
  } finally {
    act(() => root.unmount())
    vi.useRealTimers()
  }
})

it('never renders the previous node under a new connection key', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const seen: (string | undefined)[] = []
  let nodes!: ReturnType<typeof useNodes>
  function View({ connection }: { connection: string }) {
    nodes = useNodes(connection)
    seen.push(nodes.status?.nodeId)
    return null
  }
  const root = createRoot(document.createElement('div'))
  try {
    act(() => root.render(<View connection="old" />))
    act(() => nodes.changed(makePeerStatus()))
    expect(nodes.status?.nodeId).toBe('local-node')
    seen.length = 0
    act(() => root.render(<View connection="new" />))
    expect(seen).not.toContain('local-node')
  } finally {
    act(() => root.unmount())
  }
})
