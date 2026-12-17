import { expect, it } from 'vitest'
import { modelOptions } from '../../../../frontend/state-settings/index.js'

it('uses legacy model controls only when the daemon omits the capability list', () => {
  const legacy = { rows: [], codex: [{ name: 'old', levels: ['high'] }] }
  expect(modelOptions(legacy, 'codex')?.models).toEqual(legacy.codex)
  expect(modelOptions(legacy, 'claude')?.input).toBe('text')
  expect(modelOptions(legacy, 'antigravity')?.input).toBe('text')
  expect(modelOptions({ ...legacy, modelOptions: [] }, 'codex')).toBeUndefined()
  const custom = { kind: 'custom', input: 'catalog' as const, models: [{ name: 'new', levels: [] }] }
  expect(modelOptions({ ...legacy, modelOptions: [custom] }, 'custom')).toEqual(custom)
})
