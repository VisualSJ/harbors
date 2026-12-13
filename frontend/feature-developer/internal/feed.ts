import type { DiagnosticPage, DiagnosticRecord } from '@harbor/contracts'

export type Row = DiagnosticRecord & { key: string }
export type Origin = 'client' | 'server'

export function mergeRows(previous: readonly Row[], client: DiagnosticPage, server?: DiagnosticPage) {
  const rows = new Map(previous.map(row => [row.key, row]))
  function add(origin: Origin, record: DiagnosticRecord) {
    const key = origin + '-' + (record.bucket ?? record.cursor)
    rows.set(key, { ...record, key })
  }
  client.records.forEach(record => add('client', record))
  server?.records.forEach(record => add('server', record))
  return Array.from(rows.values()).sort((a, b) => b.timestampMs - a.timestampMs ||
    b.cursor - a.cursor).slice(0, 1000)
}

export function failed(row: Row) {
  return row.outcome === 'error' || row.outcome === 'unknown' || row.phase === 'failed' || row.phase === 'dropped'
}

export function matches(row: Row, query: string) {
  const value = query.trim().toLowerCase()
  return !value || [row.name, row.source, row.target, row.code, row.phase, row.outcome,
    row.trace.traceId, row.trace.spanId, row.connectionId, row.pluginId, row.instanceId, row.sessionId, row.workspaceId, row.approvalId, row.rpcId, row.turnId]
    .some(label => label?.toLowerCase().includes(value))
}

export function stats(rows: readonly Row[]) {
  const durations = rows.flatMap(row => row.durationMs === undefined ? [] : [row.durationMs]).sort((a,b) => a - b)
  const percentile = (q: number) => durations[Math.ceil(q * durations.length) - 1]
  return {
    errors: rows.filter(failed).length, samples: durations.length,
    p50: percentile(0.5), p95: percentile(0.95)
  }
}
