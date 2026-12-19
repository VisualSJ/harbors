import { expect, it } from 'vitest'
import {
  enginePermissionChoices,
  normalizePermissionTier,
  PERMISSION_TIERS,
  resolveDefaults,
  type DefaultsRow
} from '@harbor/contracts'

const rows: DefaultsRow[] = [
  { scope: 'global', id: '', version: 1, values: { agent: 'claude', modelAgent: 'claude', model: 'general', effort: 'medium' } },
  { scope: 'bot', id: 'b', version: 1, values: { agent: 'codex', modelAgent: 'codex', model: 'review', effort: 'high' } }
]

it('resolves two-tier Global and Bot defaults for Bot chats, same-host Workers, and project sessions', () => {
  expect(resolveDefaults(rows, {})).toMatchObject({ agent: 'claude', model: 'general', effort: 'medium', agentSource: 'global' })
  expect(resolveDefaults(rows, { workspaceId: 'p' })).toMatchObject({ agent: 'claude', model: 'general', effort: 'medium', agentSource: 'global' })
  expect(resolveDefaults(rows, { botId: 'b', workspaceId: 'p', botAgent: 'claude' })).toMatchObject({
    agent: 'codex', model: 'review', effort: 'high', agentSource: 'bot', modelSource: 'bot'
  })
  const worker = { workspaceId: 'p', createdByBotId: 'b', botAgent: 'claude' }
  expect(resolveDefaults(rows, worker)).toMatchObject({
    agent: 'codex', model: 'review', effort: 'high', agentSource: 'bot', modelSource: 'bot'
  })
  expect(resolveDefaults([rows[0]!], worker)).toMatchObject({
    agent: 'claude', model: 'general', effort: 'medium', agentSource: 'identity', modelSource: 'global'
  })
  expect(resolveDefaults([rows[0]!], { workspaceId: 'p', createdByBotId: 'b' })).toMatchObject({
    agent: 'claude', model: 'general', effort: 'medium', agentSource: 'global', modelSource: 'global'
  })
  expect(resolveDefaults(rows, { ...worker, selected: 'claude' }).model).toBe('general')
  expect(resolveDefaults(rows, { ...worker, selected: 'acp' }).model).toBeUndefined()
})

it('smoothly ignores legacy workspace and worker rows if passed at runtime', () => {
  const legacy = [
    ...rows,
    { scope: 'workspace', id: 'p', version: 2, values: { agent: 'codex', modelAgent: 'codex', model: 'legacy-dev' } } as unknown as DefaultsRow,
    { scope: 'worker', id: 'b', version: 1, values: { modelAgent: 'codex', model: 'legacy-worker' } } as unknown as DefaultsRow
  ]
  expect(resolveDefaults(legacy, { workspaceId: 'p' }).model).toBe('general')
  expect(resolveDefaults(legacy, { workspaceId: 'p', createdByBotId: 'b' }).model).toBe('review')
})

it('exposes the 5 native permission tiers, normalizes legacy compat, and resolves two-tier safety defaults', () => {
  expect(PERMISSION_TIERS).toEqual(['plan', 'default', 'accept-edits', 'auto', 'bypass'])

  expect(normalizePermissionTier('compat', 'antigravity')).toBe('auto')
  expect(normalizePermissionTier('compat', 'claude')).toBe('default')
  expect(normalizePermissionTier('compat', 'codex')).toBe('default')
  expect(normalizePermissionTier('always-proceed', 'antigravity')).toBe('bypass')
  expect(normalizePermissionTier('bypassPermissions', 'claude')).toBe('bypass')
  expect(normalizePermissionTier('danger-full-access', 'codex')).toBe('bypass')
  expect(normalizePermissionTier('acceptEdits', 'claude')).toBe('accept-edits')
  expect(normalizePermissionTier('read-only', 'codex')).toBe('plan')

  expect(enginePermissionChoices('antigravity').map((c) => c.name)).toEqual([
    'Plan',
    'Request Review',
    'Accept Edits',
    'Auto',
    'Turbo'
  ])
  expect(enginePermissionChoices('claude').map((c) => c.name)).toEqual([
    'Plan',
    'Default',
    'Accept Edits',
    'Auto',
    'Bypass Permissions'
  ])
  expect(enginePermissionChoices('codex').map((c) => c.name)).toEqual([
    'Read-only',
    'Request Review',
    'Workspace Write',
    'Full Auto',
    'Full Access (Turbo)'
  ])

  const withSafety: DefaultsRow[] = [
    { scope: 'global', id: '', version: 1, values: { agent: 'claude', safetyMode: 'accept-edits' } },
    { scope: 'bot', id: 'turbo-bot', version: 1, values: { agent: 'antigravity', safetyMode: 'bypass' } }
  ]
  expect(resolveDefaults(withSafety, {})).toMatchObject({
    safetyMode: 'accept-edits',
    safetySource: 'global'
  })
  expect(resolveDefaults(withSafety, { botId: 'turbo-bot' })).toMatchObject({
    safetyMode: 'bypass',
    safetySource: 'bot'
  })
  expect(
    resolveDefaults([withSafety[0]!], {
      botId: 'legacy-bot',
      botAgent: 'antigravity',
      botSafetyMode: 'compat'
    })
  ).toMatchObject({
    safetyMode: 'auto',
    safetySource: 'bot'
  })
})
