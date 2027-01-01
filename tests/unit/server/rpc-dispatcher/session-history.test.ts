import { createSqliteStorage } from '../../../../core/storage/index.js'
import { expect, it } from 'vitest'
import type { AgentEventEnvelope, AgentHistoryQuery } from '@harbor/contracts'
import { conversationHistory } from '../../../../server/rpc-dispatcher/internal/session-history.js'

it('reads long replies through bounded physical pages and UTF-16 offsets without crossing messages', () => {
  const events: AgentEventEnvelope[] = Array.from({ length: 2101 }, (_, i) => ({
    seq: i + 1, sessionId: 's', workspaceId: 'w', timestampMs: 1,
    event: { type: 'message.delta', role: 'assistant', turnId: 't',
      messageId: i === 2100 ? 'other' : 'm', delta: i === 0 ? 'a'.repeat(32767) + '😀' : 'x' }
  }))
  let calls = 0
  const read = ({ afterSeq = 0, limit = 500 }: AgentHistoryQuery) => {
    calls++
    const page = events.slice(afterSeq, afterSeq + limit)
    const toSeq = afterSeq + page.length
    return { events: page, gaps: [], sessionId: 's', fromSeq: afterSeq + 1, toSeq,
      throughSeq: events.length, hasOlder: !!afterSeq, hasNewer: toSeq < events.length,
      partialStart: false, partialEnd: false }
  }
  let detail = 1, offset = 0, text = ''
  for (let page = 0; page < 6; page++) {
    calls = 0
    const result = conversationHistory({ detail, offset }, read)
    if (!result.ok) throw Error(result.error.message)
    const item = result.value.items[0]!
    expect(calls).toBeLessThanOrEqual(4)
    expect(item.text).not.toMatch(/[\uD800-\uDBFF]$/)
    text += item.text
    if (!item.truncated) break
    if (item.nextDetail) { detail = item.nextDetail; offset = 0 }
    else offset += item.text.length
  }
  expect(detail).toBeGreaterThan(1)
  expect(text).toBe('a'.repeat(32767) + '😀' + 'x'.repeat(2099))
})

it.each([true, false])('searches split keywords only within a message (same message: %s)', same => {
  const storage = createSqliteStorage(':memory:')
  try {
    storage.upsertSession({
      sessionId: 'test', workspaceId: 'ws', cwd: '/unused', title: 'test', status: 'running',
      agentMode: 'structured', agentKind: 'generic', cols: 80, rows: 24, createdAtMs: 1, updatedAtMs: 1
    })
    for (let seq = 1; seq <= 2001; seq++) {
      storage.appendAgentEvent({ sessionId: 'test', workspaceId: 'ws', timestampMs: 1234, seq,
        event: { type: 'message.delta', turnId: 't', role: 'assistant',
          messageId: !same && seq === 1 ? 'other' : 'm', delta: seq === 1 ? 'alpha' : seq === 2 ? 'beta' : 'x' } })
    }
    let calls = 0
    const read = (q: AgentHistoryQuery) => {
      calls++
      return storage.readAgentHistory('test', q)
    }
    const rows = []
    let before: number | undefined
    for (let page = 0; page < 10; page++) {
      calls = 0
      const result = conversationHistory({ search: 'alphabeta', before }, read)
      expect(calls).toBeLessThanOrEqual(4)
      if (!result.ok) throw Error(result.error.message)
      rows.push(...result.value.items)
      before = result.value.nextBefore
      if (!before) break
    }
    expect(rows).toHaveLength(same ? 1 : 0)
    expect(before).toBeUndefined()
  } finally {
    storage.close()
  }
})
