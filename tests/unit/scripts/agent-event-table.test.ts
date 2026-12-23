import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('keeps the generated event table and replay discriminants aligned except transient quota', () => {
  execFileSync(process.execPath, ['scripts/agent-event-table.mjs'])
  const doc = readFileSync('docs/protocol/agent-event-schema.md', 'utf8').split('<!-- AgentEvent -->')[1]!.split('<!-- /AgentEvent -->')[0]!
  const names = [...doc.matchAll(/^\| `([\w.]+)`/gm)].map(match => match[1])
  const validator = readFileSync('contracts/events/internal/event-shape.ts', 'utf8')
  const cases = [...validator.matchAll(/case '([\w.]+)'/g)].map(match => match[1])
  expect(names.sort()).toEqual([...cases, 'quota.updated'].sort())
})
