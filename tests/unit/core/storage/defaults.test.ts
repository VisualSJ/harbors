import { expect, it } from 'vitest'
import {
  enginePermissionChoices,
  isEffortCompatibleWithModel,
  normalizePermissionTier,
  PERMISSION_TIERS,
  resolveAvailableEffortLevels,
  resolveBotDelegation,
  resolveDefaults,
  type DefaultsRow
} from '@harbor/contracts'

const rows: DefaultsRow[] = [
  { scope: 'workspace', id: 'p', version: 1, values: { agent: 'claude' } },
  { scope: 'agent', id: 'claude', version: 1, values: { model: 'general', effort: 'medium', safetyMode: 'accept-edits' } },
  { scope: 'agent', id: 'codex', version: 1, values: { model: 'gpt-5-codex', effort: 'high', safetyMode: 'auto' } },
  { scope: 'bot', id: 'b', version: 1, values: { model: 'review', effort: 'xhigh' } }
]

it('resolves independent Workspace, Agent Plugin, and Bot defaults without whole-row shadowing', () => {
  expect(resolveDefaults(rows, { workspaceId: 'p' })).toMatchObject({
    agent: 'claude',
    model: 'general',
    effort: 'medium',
    safetyMode: 'accept-edits',
    agentSource: 'workspace',
    modelSource: 'agent',
    effortSource: 'agent',
    safetySource: 'agent'
  })

  // Switching project Agent preserves all per-plugin configs
  const switchedProject: DefaultsRow[] = [
    { scope: 'workspace', id: 'p', version: 2, values: { agent: 'codex' } },
    ...rows.slice(1)
  ]
  expect(resolveDefaults(switchedProject, { workspaceId: 'p' })).toMatchObject({
    agent: 'codex',
    model: 'gpt-5-codex',
    effort: 'high',
    safetyMode: 'auto'
  })
  expect(resolveDefaults(switchedProject, { workspaceId: 'p',  selected: 'claude' })).toMatchObject({
    agent: 'claude',
    model: 'general',
    effort: 'medium',
    safetyMode: 'accept-edits'
  })

  // Bot inherits safetyMode from its bound Agent plugin when overriding only model/effort
  expect(resolveDefaults(rows, { botId: 'b', botAgent: 'codex' })).toMatchObject({
    agent: 'codex',
    model: 'review',
    effort: 'xhigh',
    safetyMode: 'auto',
    agentSource: 'identity',
    modelSource: 'bot',
    effortSource: 'bot',
    safetySource: 'agent'
  })

  // Bot overriding ONLY model still inherits compatible effort and safetyMode from its Agent plugin!
  const partialBotRows: DefaultsRow[] = [
    ...rows.slice(0, 3),
    { scope: 'bot', id: 'partial-bot', version: 1, values: { model: 'gpt-5-mini' } }
  ]
  const codexSpec = [
    {
      kind: 'codex',
      input: 'catalog' as const,
      models: [
        { name: 'gpt-5-codex', levels: ['low', 'medium', 'high', 'xhigh'] },
        { name: 'gpt-5-mini', levels: ['low', 'medium', 'high'] },
        { name: 'gpt-5-nano', levels: ['low'] }
      ]
    }
  ]
  expect(
    resolveDefaults(partialBotRows, {
      botId: 'partial-bot',
      botAgent: 'codex',
      modelOptions: codexSpec
    })
  ).toMatchObject({
    agent: 'codex',
    model: 'gpt-5-mini',
    effort: 'high',
    safetyMode: 'auto',
    modelSource: 'bot',
    effortSource: 'agent',
    safetySource: 'agent'
  })

  // If Bot overrides model to one whose known levels do NOT support the plugin's default effort, effort falls back cleanly to undefined
  const incompatibleModelRows: DefaultsRow[] = [
    ...rows.slice(0, 3),
    { scope: 'bot', id: 'nano-bot', version: 1, values: { model: 'gpt-5-nano' } }
  ]
  expect(
    resolveDefaults(incompatibleModelRows, {
      botId: 'nano-bot',
      botAgent: 'codex',
      modelOptions: codexSpec
    })
  ).toMatchObject({
    agent: 'codex',
    model: 'gpt-5-nano',
    effort: undefined,
    safetyMode: 'auto'
  })

  // Bot overriding ONLY effort or ONLY safetyMode inherits model from its Agent plugin
  const effortOnlyBot: DefaultsRow[] = [
    ...rows.slice(0, 3),
    { scope: 'bot', id: 'effort-bot', version: 1, values: { effort: 'low' } }
  ]
  expect(resolveDefaults(effortOnlyBot, { botId: 'effort-bot', botAgent: 'claude' })).toMatchObject({
    agent: 'claude',
    model: 'general',
    effort: 'low',
    safetyMode: 'accept-edits',
    modelSource: 'agent',
    effortSource: 'bot',
    safetySource: 'agent'
  })

  const worker = { createdByBotId: 'b', botAgent: 'codex' }
  expect(resolveDefaults(rows, worker)).toMatchObject({
    agent: 'codex',
    model: 'review',
    effort: 'xhigh',
    safetyMode: 'auto'
  })
  expect(resolveDefaults(rows, { ...worker, selected: 'claude' })).toMatchObject({
    agent: 'claude',
    model: 'general',
    effort: 'medium',
    safetyMode: 'accept-edits'
  })
  expect(resolveDefaults(rows, { ...worker, selected: 'acp' }).model).toBeUndefined()
})

it('ignores host preferences and isolates project overrides from other agents, projects and Workers', () => {
  const profiles: DefaultsRow[] = [
    { scope: 'global', id: '', version: 1, values: { agent: 'claude' } },
    { scope: 'workspace', id: 'p', version: 2, values: {
      agent: 'codex', model: 'project', speed: 'fast', safetyMode: 'bypass', codexNetwork: 'enabled'
    } },
    ...rows.slice(1)
  ]
  expect(resolveDefaults(profiles, {}).agent).toBeUndefined()
  expect(resolveDefaults(profiles, { workspaceId: 'other' }).agent).toBeUndefined()
  expect(resolveDefaults(profiles, { workspaceId: 'p' })).toMatchObject({
    agent: 'codex', model: 'project', effort: 'high', speed: 'fast', safetyMode: 'bypass', codexNetwork: 'enabled'
  })
  expect(resolveDefaults(profiles, { workspaceId: 'p', selected: 'claude' })).toMatchObject({
    model: 'general', safetyMode: 'accept-edits', speed: undefined
  })
  const worker = resolveDefaults(profiles, { workspaceId: 'p', createdByBotId: 'b', botAgent: 'codex' })
  expect(worker).toMatchObject({ model: 'review', safetyMode: 'auto' })
  expect(worker.codexNetwork).toBeUndefined()
})

it('resolves effort levels across catalog and text engines and aligns local/remote resolveBotDelegation', () => {
  expect(
    resolveAvailableEffortLevels(
      { kind: 'claude', input: 'text', models: [], effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      undefined
    )
  ).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  expect(
    resolveAvailableEffortLevels(
      { kind: 'claude', input: 'text', models: [], effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      'claude-sonnet-4-6'
    )
  ).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  expect(
    isEffortCompatibleWithModel(
      'xhigh',
      'claude',
      undefined,
      [{ kind: 'claude', input: 'text', models: [], effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }]
    )
  ).toBe(true)
  expect(
    isEffortCompatibleWithModel(
      'invalid',
      'claude',
      undefined,
      [{ kind: 'claude', input: 'text', models: [], effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }]
    )
  ).toBe(false)

  const delegationRows: DefaultsRow[] = [
    { scope: 'agent', id: 'codex', version: 1, values: { model: 'gpt-5-codex', effort: 'high', safetyMode: 'auto' } },
    { scope: 'bot', id: 'target-bot', version: 1, values: { safetyMode: 'accept-edits' } }
  ]
  expect(
    resolveBotDelegation(delegationRows, { botId: 'target-bot', agentKind: 'codex' })
  ).toMatchObject({
    kind: 'codex',
    model: 'gpt-5-codex',
    effort: 'high',
    tier: 'accept-edits',
    explicitTier: true
  })
  const nativeDelegationRows: DefaultsRow[] = [
    { scope: 'agent', id: 'codex', version: 1, values: { nativeLaunchMode: { agent: 'codex', value: 'native-fast' } } }
  ]
  expect(
    resolveBotDelegation(nativeDelegationRows, { botId: 'target-bot', agentKind: 'codex' })
  ).toMatchObject({
    kind: 'codex',
    tier: 'default',
    explicitTier: false,
    nativeLaunchMode: { agent: 'codex', value: 'native-fast' }
  })
})

it('exposes the 5 native permission tiers, normalizes legacy compat, and resolves three-tier safety defaults', () => {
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
    { scope: 'workspace', id: 'p', version: 1, values: { agent: 'claude' } },
    { scope: 'agent', id: 'claude', version: 1, values: { safetyMode: 'accept-edits' } },
    { scope: 'agent', id: 'antigravity', version: 1, values: { safetyMode: 'auto' } },
    { scope: 'bot', id: 'turbo-bot', version: 1, values: { safetyMode: 'bypass' } }
  ]
  expect(resolveDefaults(withSafety, { workspaceId: 'p' })).toMatchObject({
    safetyMode: 'accept-edits',
    safetySource: 'agent'
  })
  expect(resolveDefaults(withSafety, { botId: 'turbo-bot', botAgent: 'antigravity' })).toMatchObject({
    safetyMode: 'bypass',
    safetySource: 'bot'
  })
})
