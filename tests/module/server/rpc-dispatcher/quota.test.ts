import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  RPC_METHOD,
  type AgentQuotaSnapshot,
  type IPtyRuntime,
  type IWorkspaceService,
  type ServerEvent
} from '@harbor/contracts'
import {
  createEventBus,
  createSessionService,
  createSqliteStorage,
  type IAgentSupervisor
} from '@harbor/core'
import { createRpcDispatcher, type DispatcherConnection } from '../../../../server/rpc-dispatcher/index.js'

describe('RPC dispatcher agent.quota & quota event broadcast', () => {
  it('handles agent.quota queries with agentKind/refresh, validates params, and broadcasts quota events', async () => {
    const storage = createSqliteStorage(':memory:')
    onTestFinished(() => storage.close())
    const eventBus = createEventBus()
    const ptyRuntime = {
      onData: () => () => {},
      onExit: () => () => {},
      listSessionIds: () => [],
      dispose: async () => {}
    } as unknown as IPtyRuntime
    const sessionService = createSessionService({ storage, eventBus, ptyRuntime })

    const snapshot: AgentQuotaSnapshot = {
      agentKind: 'custom-agent',
      displayName: 'Custom Agent',
      source: 'active',
      supportsActiveRefresh: true,
      status: 'available',
      windows: [{ id: 'w1', label: '5h', remainingPercent: 85, state: 'ok' }],
      updatedAtMs: 1000
    }

    const queryQuotas = vi.fn(async () => [snapshot])
    const agentSupervisor = {
      catalog: async () => [],
      queryQuotas,
      listAgentEvents: () => [],
      lastAgentSeq: () => 0,
      pendingApprovalCount: () => 0,
      hasPendingCreations: () => false,
      hasLiveSession: () => false,
      supportsResume: () => false,
      supportsInterrupt: () => false,
      supportsConfigure: () => false,
      dispose: async () => {}
    } as unknown as IAgentSupervisor

    const workspaceService = {
      list: () => [],
      get: () => undefined
    } as unknown as IWorkspaceService

    const dispatcher = createRpcDispatcher({
      readUsage: storage.readUsage,
      workspaceService,
      sessionService,
      ptyRuntime,
      agentSupervisor,
      eventBus,
      getMetadata: () => ({
        pid: process.pid,
        bootId: 'boot-test',
        protocolVersion: 1,
        socketPath: '/tmp/test.sock',
        wsUrl: 'ws://127.0.0.1:0',
        startedAtMs: 1
      }),
      onShutdown: () => {}
    })
    onTestFinished(() => dispatcher.dispose())

    const received: ServerEvent[] = []
    const conn: DispatcherConnection = {
      id: 'client-1',
      transport: 'ws',
      clientKind: 'frontend',
      capabilities: [],
      sendFrame: () => true,
      sendEvent: (ev) => {
        received.push(ev)
        return true
      },
      sendPtyData: () => true,
      close: () => {}
    }
    dispatcher.handler.onConnect(conn)

    const report = await dispatcher.handler.onRpcRequest(conn, {
      id: 'usage', method: RPC_METHOD.AGENT_USAGE, params: { startDay: 0, days: 366 }
    })
    expect(report.result).toEqual({ sessions: 0, rows: [], backfilling: false, deferredSessions: 0 })
    const invalid = await dispatcher.handler.onRpcRequest(conn, {
      id: 'usage-invalid', method: RPC_METHOD.AGENT_USAGE, params: { startDay: 0, days: 367 }
    })
    expect(invalid.error?.code).toBe('INVALID_ARGUMENT')
    const res = await dispatcher.handler.onRpcRequest(conn, {
      id: 'req-1',
      method: RPC_METHOD.AGENT_QUOTA,
      params: { agentKind: 'custom-agent', refresh: true }
    })
    expect(res.error).toBeUndefined()
    expect(queryQuotas).toHaveBeenCalledWith({ agentKind: 'custom-agent', refresh: true })
    expect(res.result).toEqual({ quotas: [snapshot] })

    // Invalid params rejected by RPC_POLICIES schema
    const badRes = await dispatcher.handler.onRpcRequest(conn, {
      id: 'req-2',
      method: RPC_METHOD.AGENT_QUOTA,
      params: { refresh: 'not-a-boolean' }
    })
    expect(badRes.error?.code).toBe('INVALID_ARGUMENT')

    // Host-level quota event broadcasts to connected clients
    eventBus.publish({ kind: 'quota', payload: { type: 'quota.updated', snapshot } })
    expect(received.some((ev) => ev.kind === 'quota' && ev.payload.snapshot.agentKind === 'custom-agent')).toBe(true)
  })
})
