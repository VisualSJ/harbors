import { expect, it } from 'vitest'
import { DiagnosticBuffer, createTrace, type DiagnosticInput } from '@harbor/contracts'
import { failed, matches, mergeRows, stats } from '../../../../frontend/feature-developer/internal/feed.js'

it('merges independent cursors, replaces stream samples and exposes related failures', () => {
  const client = new DiagnosticBuffer()
  const server = new DiagnosticBuffer()
  const trace = createTrace()
  const sample: DiagnosticInput = { trace, name: 'pty.data', phase: 'stream', source: 'server', target: 'client' }
  client.record(sample)
  server.record({ ...sample, name: 'workspace.diff', durationMs: 15, phase: 'completed' })
  const before = mergeRows([], client.read(), server.read())
  expect(before).toHaveLength(2)
  client.record(sample)
  client.record({ ...sample, name: 'diff.open', phase: 'failed', outcome: 'error', code: 'UNAVAILABLE', durationMs: 20 })
  const next = mergeRows(before, client.read({ after: 1 }))
  expect(next).toHaveLength(3)
  expect(next.filter(failed)).toHaveLength(1)
  expect(next.find(row => matches(row, 'pty'))?.count).toBe(2)
  expect(next.find(row => matches(row, 'unavailable'))?.trace.traceId).toBe(trace.traceId)
  expect(stats(next)).toEqual({ samples: 2, errors: 1, p50: 15, p95: 20 })
})
