import { createHash, randomUUID } from 'node:crypto'
import {
  arbitrateTaskSafetyMode,
  extractTargetHostFromRef,
  serializeTaskContentForHash,
  type PermissionTier,
  type TaskExecutionGrant,
  type TaskExecutionGrantGranter,
  type TaskExecutionGrantScope,
  type TaskRecord
} from '@harbor/contracts'

export type TaskCommandActor =
  | { readonly kind: 'local_admin' }
  | {
      readonly kind: 'remote_device'
      readonly deviceId: string
      readonly hostId?: string
      readonly canExecute?: boolean
    }
  | {
      readonly kind: 'managed_session'
      readonly sessionId: string
    }

export interface IssueTaskGrantOptions {
  readonly actor: TaskCommandActor
  readonly scope: TaskExecutionGrantScope
  readonly allowSchedule: boolean
  readonly allowMissedCatchUp: boolean
  readonly nowMs: number
  readonly overrideMaxSafetyMode?: PermissionTier
  readonly overrideGrantedBy?: TaskExecutionGrantGranter
  readonly overridePersonalOwner?: boolean
}

export type TaskGrantVerificationFailureCode =
  | 'GRANT_MISSING'
  | 'GRANT_INVALIDATED'
  | 'GRANT_REVOKED'
  | 'CONTENT_HASH_MISMATCH'
  | 'TARGET_MISMATCH'
  | 'SCHEDULE_NOT_ALLOWED'
  | 'CATCH_UP_NOT_ALLOWED'
  | 'DEVICE_REVOKED'
  | 'BYPASS_DENIED'
  | 'SAFETY_MODE_EXCEEDS_CEILING'

export type TaskGrantVerificationResult =
  | {
      readonly ok: true
      readonly grant: TaskExecutionGrant
      readonly effectiveSafetyMode?: PermissionTier
    }
  | {
      readonly ok: false
      readonly code: TaskGrantVerificationFailureCode
      readonly reason: string
    }

export interface VerifyTaskGrantOptions {
  readonly requireSchedule?: boolean
  readonly requireMissedCatchUp?: boolean
  readonly requestedSafetyMode?: PermissionTier | null
  readonly targetCeilingMode?: PermissionTier | null
  readonly isCrossHost?: boolean
  readonly isDeviceAllowed?: (deviceId: string) => boolean
}

export function computeTaskContentHash(
  task: Pick<TaskRecord, 'title' | 'description' | 'acceptance'> &
    Partial<Pick<TaskRecord, 'assigneeBotId' | 'launchSafetyMode' | 'nativeLaunchMode' | 'schedule'>> & {
      readonly targetHost?: string | null
    }
): string {
  const serialized = serializeTaskContentForHash(task)
  return createHash('sha256').update(serialized, 'utf8').digest('hex')
}

export function normalizeTaskActor(actor?: TaskCommandActor): TaskCommandActor {
  if (!actor || actor.kind === 'local_admin') {
    return { kind: 'local_admin' }
  }
  return actor
}

export function canActorExecuteTask(actor: TaskCommandActor): boolean {
  if (actor.kind === 'local_admin') return true
  if (actor.kind === 'managed_session') return false
  return actor.canExecute !== false
}

export function requestedTaskSafetyMode(
  task: Pick<TaskRecord, 'launchSafetyMode' | 'schedule'>
): PermissionTier | undefined {
  return task.launchSafetyMode ?? task.schedule?.recurrence?.launchSafetyMode ?? undefined
}

export function issueTaskExecutionGrant(
  task: Pick<TaskRecord, 'title' | 'description' | 'acceptance'> &
    Partial<Pick<TaskRecord, 'assigneeBotId' | 'launchSafetyMode' | 'nativeLaunchMode' | 'schedule'>>,
  options: IssueTaskGrantOptions
): TaskExecutionGrant {
  const grantedBy: TaskExecutionGrantGranter =
    options.overrideGrantedBy ??
    (options.actor.kind === 'remote_device'
      ? {
          kind: 'remote_device',
          deviceId: options.actor.deviceId,
          ...(options.actor.hostId ? { hostId: options.actor.hostId } : {})
        }
      : { kind: 'local_admin' })

  const requestedMode = requestedTaskSafetyMode(task)
  if (grantedBy.kind !== 'local_admin' && (task.nativeLaunchMode || task.schedule?.recurrence?.nativeLaunchMode)) {
    throw Error('历史受限身份不能授权原厂自定义模式，请本人重新授权')
  }
  if (grantedBy.kind === 'remote_device' && requestedMode === 'bypass') {
    throw Error('远程设备严禁批准 bypass 执行权限档位')
  }

  const maxSafetyMode: PermissionTier =
    options.overrideMaxSafetyMode ??
    requestedMode ??
    (grantedBy.kind === 'remote_device' ? 'auto' : 'bypass')

  if (grantedBy.kind === 'remote_device' && maxSafetyMode === 'bypass') {
    throw Error('远程设备严禁持有 bypass 执行授权')
  }

  const assigneeBotId = task.assigneeBotId?.trim() || null
  const targetHost = extractTargetHostFromRef(assigneeBotId)
  return {
    grantId: `grant_${randomUUID()}`,
    ...((options.overridePersonalOwner ?? (options.overrideGrantedBy === undefined && options.actor.kind === 'local_admin')) ? { personalOwner: true as const } : {}),
    grantedBy,
    grantScope: options.scope,
    taskContentHash: computeTaskContentHash(task),
    targetHost,
    assigneeBotId,
    maxSafetyMode,
    allowSchedule: options.allowSchedule,
    allowMissedCatchUp: options.allowMissedCatchUp,
    grantedAtMs: options.nowMs,
    authorizationStatus: 'active'
  }
}

export function verifyTaskExecutionGrant(
  task: Pick<TaskRecord, 'title' | 'description' | 'acceptance'> &
    Partial<Pick<TaskRecord, 'assigneeBotId' | 'launchSafetyMode' | 'nativeLaunchMode' | 'schedule' | 'executionGrant'>>,
  options: VerifyTaskGrantOptions = {}
): TaskGrantVerificationResult {
  const grant = task.executionGrant
  if (!grant) {
    return {
      ok: false,
      code: 'GRANT_MISSING',
      reason: '任务缺少有效执行授权（TaskExecutionGrant），请重新批准启动'
    }
  }
  if (grant.authorizationStatus === 'authorization_revoked') {
    return {
      ok: false,
      code: 'GRANT_REVOKED',
      reason: '任务执行授权已被撤销（authorization_revoked），需本人重新授权'
    }
  }
  if (grant.authorizationStatus !== 'active') {
    return {
      ok: false,
      code: 'GRANT_INVALIDATED',
      reason: '任务执行授权已失效，请由具备 taskExecute 权限的主体重新批准'
    }
  }

  const currentHash = computeTaskContentHash(task)
  if (grant.taskContentHash !== currentHash) {
    return {
      ok: false,
      code: 'CONTENT_HASH_MISMATCH',
      reason: '任务内容或配置在授权后已变更（taskContentHash 不匹配），原授权已失效'
    }
  }

  const assigneeBotId = task.assigneeBotId?.trim() || null
  const targetHost = extractTargetHostFromRef(assigneeBotId)
  if (grant.assigneeBotId !== assigneeBotId || grant.targetHost !== targetHost) {
    return {
      ok: false,
      code: 'TARGET_MISMATCH',
      reason: '任务目标主机或目标 Bot 与授权记录不一致'
    }
  }

  if (options.requireSchedule && !grant.allowSchedule) {
    return {
      ok: false,
      code: 'SCHEDULE_NOT_ALLOWED',
      reason: '当前执行授权不允许定时或循环自动触发'
    }
  }

  if (options.requireMissedCatchUp && !grant.allowMissedCatchUp) {
    return {
      ok: false,
      code: 'CATCH_UP_NOT_ALLOWED',
      reason: '当前执行授权不允许离线错过补跑（catch_up_once）'
    }
  }

  const remoteDeviceId =
    grant.grantedBy.kind === 'remote_device' ? grant.grantedBy.deviceId : undefined
  const isRemoteGrant = remoteDeviceId !== undefined
  const requestedMode =
    options.requestedSafetyMode !== undefined
      ? options.requestedSafetyMode
      : requestedTaskSafetyMode(task)

  if (isRemoteGrant) {
    if (grant.maxSafetyMode === 'bypass' || requestedMode === 'bypass') {
      return {
        ok: false,
        code: 'BYPASS_DENIED',
        reason: '远程设备授权严禁以 bypass 档位执行任务'
      }
    }
    if (options.isDeviceAllowed && !options.isDeviceAllowed(remoteDeviceId)) {
      return {
        ok: false,
        code: 'DEVICE_REVOKED',
        reason: '原签发设备已被撤销或失去 taskExecute 权限，授权不再有效'
      }
    }
  }

  // Personal authorization records a user decision, not a mode ceiling. Legacy
  // grants retain their original limits until explicitly re-authorized.
  if (grant.personalOwner === true && grant.grantedBy.kind === 'local_admin') {
    return { ok: true, grant, ...(requestedMode ? { effectiveSafetyMode: requestedMode } : {}) }
  }

  if (task.nativeLaunchMode || task.schedule?.recurrence?.nativeLaunchMode) {
    return { ok: false, code: 'SAFETY_MODE_EXCEEDS_CEILING', reason: '历史受限授权不支持原厂自定义模式，请本人重新授权' }
  }

  if (options.targetCeilingMode) {
    const arb = arbitrateTaskSafetyMode({
      requestedMode,
      targetCeilingMode: options.targetCeilingMode,
      grantMaxMode: grant.maxSafetyMode,
      isRemoteOrCrossHost: Boolean(options.isCrossHost || isRemoteGrant)
    })
    if (!arb.ok) {
      return { ok: false, code: arb.code, reason: arb.reason }
    }
    return { ok: true, grant, effectiveSafetyMode: arb.effectiveMode }
  }

  if (requestedMode) {
    const arb = arbitrateTaskSafetyMode({
      requestedMode,
      targetCeilingMode: grant.maxSafetyMode,
      grantMaxMode: grant.maxSafetyMode,
      isRemoteOrCrossHost: Boolean(options.isCrossHost || isRemoteGrant)
    })
    if (!arb.ok) {
      return { ok: false, code: arb.code, reason: arb.reason }
    }
    return { ok: true, grant, effectiveSafetyMode: arb.effectiveMode }
  }

  return { ok: true, grant }
}
