import {
  createHarborError,
  err,
  normalizePermissionTier,
  ok,
  resolveDefaults,
  type AdapterSafetyCapabilities,
  type AgentConfigOption,
  type BotRecord,
  type DefaultsRow,
  type PermissionTier,
  type Result,
  type SessionRecord
} from '@harbor/contracts'
import type { ActiveStructuredHandle } from './types.js'

export function checkAdapterSafetyCapabilities(
  capabilities: AdapterSafetyCapabilities | undefined,
  mode: PermissionTier | undefined,
  agentKind: string
): Result<void> {
  if (!mode || !capabilities) return ok(undefined)
  if (!capabilities.enforce) {
    return err(
      createHarborError(
        'CONFLICT',
        `${agentKind} 适配器无法强制执行权限档位 ${mode}，已拒绝启动（fail-closed）`
      )
    )
  }
  if (!capabilities.supportedModes.includes(mode)) {
    return err(
      createHarborError(
        'CONFLICT',
        `${agentKind} 适配器不支持目标权限档位 ${mode}，已拒绝启动（fail-closed）`
      )
    )
  }
  return ok(undefined)
}

export function safetyMode(
  bot: BotRecord | undefined,
  session: Pick<SessionRecord, 'agentKind' | 'createdByBotId' | 'botId' | 'delegatedFrom' | 'launch'>,
  defaultsRows: readonly DefaultsRow[] = []
): PermissionTier | undefined {
  if (!session.createdByBotId && !session.botId && !session.delegatedFrom) {
    return undefined
  }
  const explicitSessionTier = normalizePermissionTier(session.launch?.safetyMode, session.agentKind)
  if (explicitSessionTier) return explicitSessionTier

  const resolved = resolveDefaults(defaultsRows, {
    botId: session.botId,
    createdByBotId: session.createdByBotId,
    botAgent: bot?.agentKind,
    botSafetyMode: bot?.safetyMode,
    selected: session.agentKind ?? undefined
  })
  if (resolved.safetyMode) return resolved.safetyMode

  if (!bot) return session.agentKind === 'antigravity' ? 'default' : undefined
  if (bot.safetyMode && bot.safetyMode !== 'compat') {
    return normalizePermissionTier(bot.safetyMode, session.agentKind)
  }
  // Converge unconfigured Bots (including Antigravity without explicit tier) to fail-safe 'default'.
  // Bots with explicit persisted 'auto' are already handled by resolveDefaults/bot.safetyMode above.
  return session.agentKind === 'antigravity' ? 'default' : undefined
}

export async function applySafety(
  handle: ActiveStructuredHandle,
  mode: PermissionTier | undefined,
  currentOptions?: readonly AgentConfigOption[]
): Promise<Result<void>> {
  if (!mode || handle.appliedMode === mode) return ok(undefined)
  const live = handle.liveSession
  const capCheck = checkAdapterSafetyCapabilities(live.safetyCapabilities, mode, live.agentKind)
  if (!capCheck.ok) return capCheck
  const failure = (detail: string) =>
    err(
      createHarborError(
        'CONFLICT',
        `${live.agentKind} 无法应用执行权限 ${mode}，请检查权限设置。 ${detail}`
      )
    )
  if (!live.setConfigOption) return failure('Agent 不支持切换模式')

  let targetValue: string = mode
  const modeOpt = currentOptions?.find((o) => o.id === 'mode')
  if (modeOpt && modeOpt.options.length > 0 && !modeOpt.options.some((c) => c.value === mode && !c.disabled)) {
    const matched = modeOpt.options.find(
      (c) => !c.disabled && normalizePermissionTier(c.value, live.agentKind) === mode
    )
    if (!matched) {
      return failure('底层引擎不支持该权限档位')
    }
    targetValue = matched.value
  }

  try {
    const result = await live.setConfigOption('mode', targetValue)
    if (!result.ok) return failure(result.error.message)
    const expectedTier = normalizePermissionTier(targetValue, live.agentKind)
    const confirmed = result.value.some(
      (o) =>
        o.id === 'mode' &&
        (o.currentValue === targetValue ||
          (expectedTier !== undefined &&
            normalizePermissionTier(o.currentValue, live.agentKind) === expectedTier))
    )
    if (!confirmed) return failure('Agent 未确认该模式')
    handle.appliedMode = mode
    return ok(undefined)
  } catch (error) {
    return failure(String(error))
  }
}
