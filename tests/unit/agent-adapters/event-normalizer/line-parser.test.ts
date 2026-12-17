import { expect, it } from 'vitest'
import type { AgentEvent } from '@harbor/contracts'
import { createBufferedEventEmitter, createLineParser } from '../../../../agent-adapters/event-normalizer/index.js'

it('decodes split UTF-8 and keeps equal deltas before and after subscribing', () => {
  const event: AgentEvent = {
    type: 'message.delta', turnId: 't', messageId: 'm', role: 'assistant', delta: '中文🌐'
  }
  const json = JSON.stringify(event)
  const events = createBufferedEventEmitter<unknown>()
  const lines = createLineParser(events.emit)
  for (const byte of Buffer.from(json + '\r\n')) {
    lines.push(Buffer.from([byte]))
    lines.push('')
  }
  const received: unknown[] = []
  const off = events.subscribe(value => received.push(value))
  lines.push(json)
  lines.flush()
  lines.flush()
  off()
  expect(received).toEqual([event, event])
})

it('drops unfinished bytes on reset and ends them before text or flush without corrupting later lines', () => {
  const parsed: unknown[] = []
  const raw: string[] = []
  const lines = createLineParser(value => parsed.push(value), line => raw.push(line))
  const partial = Buffer.from('🌐').subarray(0, 2)
  lines.push('discard')
  lines.push(partial)
  lines.reset()
  lines.push(Buffer.from(' \r\n{invalid}\n{"text":"'))
  lines.push(partial)
  lines.push('!"}\n')
  lines.push(partial)
  lines.flush()
  lines.push(Buffer.from('"完整"\n'))
  expect(raw).toEqual(['{invalid}', '�'])
  expect(parsed).toEqual([{ text: '�!' }, '完整'])
})
