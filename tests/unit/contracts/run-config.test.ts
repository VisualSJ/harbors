import { expect, it } from 'vitest'
import { transferModelSettings, matchesSelection, normalizePermissionTier, readRunConfig, transferRunConfig, availableSpeeds } from '@harbor/contracts'

it('retains old session values locally and confines extensions to their owner', () => {
  const config = readRunConfig('codex', {
    model: 'special', runtimeNativeMode: 'local', effort: 'ultra', speed: 'ultrafast'
  })
  expect(matchesSelection('claude', 'thought_level', 'ultra', config.effort)).toBe(false)
  expect(matchesSelection('codex', 'thought_level', 'ultra', config.effort)).toBe(true)
  expect(config.effort).toEqual({ type: 'custom', adapter: 'codex', value: 'ultra' })
  expect(transferRunConfig(config, 'codex')).toEqual(config)
  expect(transferRunConfig(config, 'claude')).toEqual({
    agent: 'claude', model: 'default', effort: 'low', speed: 'standard', permission: 'plan'
  })
})

it('keeps common settings independent and never classifies dontAsk as bypass', () => {
  expect(normalizePermissionTier('dontAsk', 'claude')).toBeUndefined()
  const config = readRunConfig('claude', { nativeLaunchMode: 'dontAsk', effort: 'max', speed: 'fast' })
  expect(transferRunConfig(config, 'codex')).toMatchObject({ permission: 'plan', effort: 'max', speed: 'fast' })
  expect(readRunConfig('old', {})).toMatchObject({ effort: null, speed: null, model: 'default' })
})

it('does not borrow speed capabilities from another model', () => {
  const models = [{ name: 'a', speeds: ['standard', 'fast'] }, { name: 'b' }]
  expect(availableSpeeds({ models }, 'b')).toEqual([])
})

it('constrains cross-adapter fallback to the selected target model', () => {
  const source = readRunConfig('codex', { effort: 'persistent', speed: 'ultrafast' })
  const spec = { models: [
    { name: 'a', levels: ['low'], speeds: ['standard'] },
    { name: 'b', levels: ['medium'] }
  ] }
  expect(transferModelSettings(source, 'other', { model: 'a' }, spec)).toEqual({
    model: 'a', effort: 'low', speed: 'standard'
  })
  expect(transferModelSettings(source, 'other', { model: 'b', effort: 'medium' }, spec)).toEqual({
    model: 'b', effort: 'medium', speed: undefined
  })
})
