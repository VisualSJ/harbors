import { normalizePermissionTier, type AgentConfigOption, type SessionRecord } from '@harbor/contracts'
import type { TranslatorFn } from '../../design-system/index.js'
import { isModeOption } from './composer-ux.js'

interface Input {
  record?: SessionRecord
  kind: string | null
  offline: boolean
  running: boolean
  unavailable: boolean
  configurable: boolean
  firstTurn: boolean
  syncing: boolean
  failed: boolean
  launchMode: AgentConfigOption
  runtime: readonly AgentConfigOption[]
  t: TranslatorFn
}

export function sessionPermissions({
  record, kind, offline, running, unavailable, configurable, firstTurn,
  syncing, failed, launchMode, runtime, t
}: Input) {
  const launch = record?.launch
  const handoff = record?.status === 'dormant' && launch?.switchedAtSeq &&
    (launch.lastActiveSeq ?? 0) < launch.switchedAtSeq
  const saved = launch?.runtimeNativeMode ?? launch?.nativeLaunchMode ?? launch?.safetyMode
  const live = runtime.find(isModeOption)
  const reason = offline ? t('nodes.hostOfflineReadonly')
    : syncing ? t(failed ? 'chat.modeSyncFailed' : 'chat.modeSync')
    : record?.sideOfSessionId ? t('chat.modeSide')
    : unavailable ? t('chat.modeUnavailable')
    : running ? t('chat.modeRunning')
    : !configurable ? t('chat.modeReadOnly') : undefined

  // Never infer permission from a Bot default or another engine's last menu.
  if (syncing && !offline) {
    return { mode: { ...launchMode, currentValue: reason!, options: [] }, reason }
  }
  if (record?.sideOfSessionId) {
    return { mode: { ...launchMode, currentValue: 'plan', options: [{ value: 'plan', name: 'Plan' }] }, reason }
  }
  const prelaunch = firstTurn || Boolean(handoff && !live)
  let mode = prelaunch ? launchMode : live
  // A sleeping process cannot override a newer saved selection with its last menu.
  const mismatch = !prelaunch && record?.status === 'dormant' && saved && live &&
    (normalizePermissionTier(saved, kind) ?? saved) !==
    (normalizePermissionTier(live.currentValue, kind) ?? live.currentValue)
  if (offline || !mode || mismatch) {
    const name = launchMode.options.find(o => o.value === saved)?.name ?? saved
    return {
      mode: { ...launchMode, currentValue: name ? t('chat.modeSaved', { name }) : t('chat.modeUnknown'), options: [] },
      reason: reason ?? t('chat.modeFixed')
    }
  }
  const current = mode.currentValue
  if (handoff && prelaunch) mode = { ...mode, description: t('chat.modeHandoff') }
  if (!mode.options.some(choice => choice.value === current)) {
    return { mode, reason: reason ?? t('chat.modeFixed') }
  }
  const fixed = !mode.options.some(o => !o.disabled && o.value !== current)
  const turbo = !prelaunch && kind === 'antigravity' && normalizePermissionTier(current, kind) === 'bypass'
  return { mode, reason: reason ?? (fixed ? t(turbo ? 'chat.modeTurboLaunch' : 'chat.modeFixed') : undefined) }
}
