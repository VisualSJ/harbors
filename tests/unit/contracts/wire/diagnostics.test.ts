import { expect, it } from 'vitest'
import {
  DiagnosticBuffer, RPC_METHOD, RPC_POLICIES, RpcRequestSchema, createTrace, validateRpcParams,
  type DiagnosticInput
} from '../../../../contracts/index.js'

const sample: DiagnosticInput = {
  name: 'agent.approve', phase: 'received', source: 'client', target: 'server', trace: createTrace()
}

it('preserves v1 requests and validates the trace and migrated parameters', () => {
  const legacy = { id: '1', method: 'workspace.list', params: {} }
  expect(RpcRequestSchema.parse(legacy)).toEqual(legacy)
  expect(RpcRequestSchema.safeParse({ ...legacy, trace: { traceId: 'secret' } }).success).toBe(false)
  const child = createTrace(sample.trace)
  expect(child.traceId).toBe(sample.trace.traceId)
  expect(child.parentSpanId).toBe(sample.trace.spanId)
  expect(child.spanId).not.toBe(child.parentSpanId)
  expect(validateRpcParams('agent.approve', { sessionId: 'x', requestId: 'r', decision: 'maybe' })).toBe(false)
  expect(validateRpcParams('workspace.directories', { path: '', offset: -1 })).toBe(false)
  expect(validateRpcParams('diagnostics.read', { after: -1 })).toBe(false)
  expect(validateRpcParams('diagnostics.read', { limit: 501 })).toBe(false)
  expect(validateRpcParams('diagnostics.read', { token: 'text' })).toBe(false)
  expect(validateRpcParams('diagnostics.read', { after: 0, limit: 100 })).toBe(true)
  expect(Object.keys(RPC_POLICIES).sort()).toEqual(Object.values(RPC_METHOD).sort())
  expect(RPC_POLICIES['diagnostics.read'].permission).toBe('local')
  expect(RPC_POLICIES['agent.approve'].readonly).toBe(false)
})

it('keeps only projected metadata, separates approval and RPC IDs and ignores diagnostic traffic', () => {
  const buffer = new DiagnosticBuffer()
  const unsafe = {
    ...sample, trace: { ...sample.trace, payload: 'secret' }, code: 'secret', approvalId: 'secret-approval',
    rpcId: 'secret-rpc', pluginId: 'secret', instanceId: 'secret', connectionId: 'secret', sessionId: 'secret',
    turnId: 'secret', message: 'secret', token: 'secret', input: 'secret', Cookie: 'secret', argv: ['secret']
  }
  for (const name of ['secret', 'hello', 'lan.decide', 'diagnostics.read']) buffer.record({ ...unsafe, name })
  buffer.record(unsafe)
  const page = buffer.read()
  expect(page.records).toHaveLength(1)
  expect(page.records[0]!.approvalId).not.toBe(page.records[0]!.rpcId)
  expect(JSON.stringify(page)).not.toContain('secret')
  expect(buffer.read({ after: page.cursor }).records).toEqual([])
  expect(Object.isFrozen(page.records[0]?.trace)).toBe(true)
  expect(() => buffer.record({ ...sample, get trace(): never { throw Error('secret') } })).not.toThrow()
  expect(buffer.read().dropped).toBe(1)
})

it('coalesces streams by session, preserves incremental cursors, and bounds memory', () => {
  const buffer = new DiagnosticBuffer(3)
  for (let seq = 1; seq <= 200; seq++) buffer.record({ ...sample, name: 'message.delta', sessionId: 's', seq })
  buffer.record({ ...sample, name: 'message.delta', sessionId: 'other', seq: 1 })
  const page = buffer.read({ limit: 1 })
  expect(page).toMatchObject({ hasMore: true, cursor: 200, records: [{ seq: 200, count: 200 }] })
  expect(buffer.read({ after: page.cursor }).records).toHaveLength(1)
  buffer.record(sample)
  buffer.record(sample)
  expect(buffer.read()).toMatchObject({ cursor: 203, dropped: 1 })
  expect(buffer.read().records).toHaveLength(3)
  buffer.reset()
  expect(buffer.read()).toEqual({ cursor: 0, dropped: 0, records: [], hasMore: false })
})

it('keeps per-connection stream totals separate even for the same PTY', () => {
  const buffer = new DiagnosticBuffer()
  const pty = { ...sample, sessionId: 'pty', name: 'pty.data', phase: 'stream' as const }
  for (const connectionId of ['abc', 'def', 'abc']) buffer.record({ ...pty, connectionId })
  expect(buffer.read().records.map(record => record.count)).toEqual([1, 2])
})

it('leaves time for ACP startup and configuration on create, import and wake', () => {
  for (const method of ['bot.createSession', 'agent.create', 'agent.importExternal', 'agent.sendTurn', 'worker.start', 'worker.send'] as const) {
    expect(RPC_POLICIES[method].timeoutMs).toBeGreaterThan(8_000 + 60_000 + 8_000)
  }
  expect(RPC_POLICIES['agent.approve'].timeoutMs).toBe(15_000)
})
