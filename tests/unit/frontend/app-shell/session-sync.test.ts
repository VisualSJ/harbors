import { ok, type SessionRecord } from '@harbor/contracts'
import { afterEach, expect, it, vi } from 'vitest'
import { sharedProtocolClient } from '../../../../frontend/protocol-client/index.js'
import { useAgentsStore } from '../../../../frontend/state-agents/index.js'
import { useTerminalsStore } from '../../../../frontend/state-terminals/index.js'
import { applySessionFact, reconcileAgentSessions } from '../../../../frontend/app-shell/internal/session-sync.js'

const active: SessionRecord = {
  sessionId: 'agent', workspaceId: 'project', cwd: '/', title: 'Review',
  agentMode: 'structured', agentKind: 'codex', status: 'idle', management: 'active',
  cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
}
const agents = useAgentsStore.getState
const sessions = useTerminalsStore.getState

afterEach(() => {
  agents().reset()
  sessions().reset()
  vi.restoreAllMocks()
})

it('keeps both projections read-only after stale create/update facts, until explicit restore', async () => {
  const { sessionId } = active
  const archived = { ...active, management: 'archived', status: 'dormant' } as const
  const rpc = vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok({
    sessionId, events: [], fromSeq: 0, toSeq: 0, throughSeq: 0, gaps: [],
    hasOlder: false, hasNewer: false, partialStart: false, partialEnd: false
  }))
  applySessionFact({ type: 'session.created', session: active })
  applySessionFact({ type: 'session.archived', session: archived })
  applySessionFact({ type: 'session.created', session: active })
  applySessionFact({ type: 'session.updated', session: active })
  expect(sessions().sessions).toEqual([archived])
  expect(agents().bySession[sessionId]?.status).toBe('dormant')
  agents().setHistoryConnected(true)
  const release = agents().retainHistory(sessionId, 'live')
  await new Promise(resolve => setImmediate(resolve))
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(['agent.history'])
  applySessionFact({ type: 'session.restored', session: active })
  await new Promise(resolve => setImmediate(resolve))
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(['agent.history', 'agent.subscribe'])
  release()
})

it('drops an offline deletion on reconnect and ignores a late restore', async () => {
  applySessionFact({ type: 'session.created', session: active })
  vi.spyOn(sharedProtocolClient, 'call').mockResolvedValue(ok({ sessions: [] }))
  expect(await sessions().loadSessions()).toBe(true)
  reconcileAgentSessions()
  applySessionFact({ type: 'session.restored', session: active })
  expect(sessions().sessions).toEqual([])
  expect(agents().bySession).toEqual({})
})

it('keeps listed sessions until an explicit removal', () => {
  applySessionFact({ type: 'session.created', session: active })
  reconcileAgentSessions()
  expect(agents().bySession[active.sessionId]).toBeDefined()
  applySessionFact({ type: 'session.removed', sessionId: active.sessionId })
  expect(agents().bySession).toEqual({})
  expect(sessions().sessions).toEqual([])
})
