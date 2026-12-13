import { expect, it } from 'vitest'
import { resolveDefaults, type DefaultsRow } from '@harbor/contracts'

const rows: DefaultsRow[] = [
  { scope: 'global', id: '', version: 1, values: { agent: 'claude', modelAgent: 'claude', model: 'general' } },
  { scope: 'workspace', id: 'p', version: 2, values: { agent: 'codex', modelAgent: 'codex', model: 'dev', effort: 'high' } },
  { scope: 'bot', id: 'b', version: 1, values: { agent: 'codex', modelAgent: 'codex', model: 'review' } },
  { scope: 'worker', id: 'b', version: 1, values: { modelAgent: 'codex', model: 'small' } }
]
it('separates Bot identity, worker and project defaults and scopes models to compatible agents', () => {
  expect(resolveDefaults(rows, {}).model).toBe('general')
  expect(resolveDefaults(rows, { workspaceId: 'p' })).toMatchObject({ model: 'dev', effort: 'high' })
  expect(resolveDefaults(rows, { botId: 'b', workspaceId: 'p', botAgent: 'claude' })).toMatchObject({
    agent: 'codex', model: 'review', effort: undefined, agentSource: 'bot'
  })
  const worker = { workspaceId: 'p', createdByBotId: 'b' }
  expect(resolveDefaults(rows, worker)).toMatchObject({ model: 'small', modelSource: 'worker', effort: undefined })
  expect(resolveDefaults(rows.slice(0, 3), worker).model).toBe('dev')
  expect(resolveDefaults(rows, { ...worker, selected: 'claude' }).model).toBe('general')
  expect(resolveDefaults(rows, { ...worker, selected: 'acp' }).model).toBeUndefined()
})
