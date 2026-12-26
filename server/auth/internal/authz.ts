import {
  NON_RPC_AUTHZ_RULES,
  resolveCompositeSubAction,
  RPC_METHOD,
  RPC_POLICIES,
  type AuthzActionRule,
  type AuthzContext,
  type AuthzDecision,
  type AuthzPort,
  type RpcMethod
} from '@harbor/contracts'

const MANAGED_AGENT_ALWAYS_DENIED: ReadonlySet<string> = new Set([
  RPC_METHOD.AGENT_APPROVE,
  RPC_METHOD.SETTINGS_SAVE,
  RPC_METHOD.WORKSPACE_UPDATE,
  RPC_METHOD.BOT_UPDATE,
  RPC_METHOD.BOT_CREATE,
  RPC_METHOD.BOT_REMOVE,
  RPC_METHOD.BOT_CREATE_SESSION,
  RPC_METHOD.AGENT_SET_CONFIG,
  RPC_METHOD.NODE_MANAGE,
  RPC_METHOD.NODE_CALL,
  RPC_METHOD.SESSION_DELETE,
  RPC_METHOD.SESSION_PROMOTE_SIDE_CHAT,
  'http.localImage'
])

const MANAGED_AGENT_BOT_ONLY_SESSION_OPS: ReadonlySet<string> = new Set([
  RPC_METHOD.SESSION_STOP,
  RPC_METHOD.SESSION_ARCHIVE,
  RPC_METHOD.SESSION_RESTORE,
  RPC_METHOD.SESSION_RENAME,
  RPC_METHOD.AGENT_HIBERNATE,
  RPC_METHOD.TERMINAL_KILL
])

const MANAGED_AGENT_BOT_ONLY_SPAWN_OPS: ReadonlySet<string> = new Set([
  RPC_METHOD.WORKER_START,
  RPC_METHOD.WORKER_SEND,
  RPC_METHOD.WORKER_STOP,
  RPC_METHOD.AGENT_CREATE,
  RPC_METHOD.AGENT_IMPORT_EXTERNAL,
  RPC_METHOD.TERMINAL_CREATE
])

function allow(reason = 'Authorized'): AuthzDecision {
  return { allowed: true, reason, code: 'ALLOWED' }
}

function deny(
  code: AuthzDecision['code'],
  reason: string,
  requiredCapability?: AuthzDecision['requiredCapability']
): AuthzDecision {
  return requiredCapability ? { allowed: false, reason, code, requiredCapability } : { allowed: false, reason, code }
}

function lookupRule(action: string): AuthzActionRule | null {
  if (Object.hasOwn(NON_RPC_AUTHZ_RULES, action)) {
    return NON_RPC_AUTHZ_RULES[action as keyof typeof NON_RPC_AUTHZ_RULES]
  }
  if (Object.hasOwn(RPC_POLICIES, action)) {
    return RPC_POLICIES[action as RpcMethod].authzRule
  }
  return null
}

function isBypassRequestedByParams(action: string, params?: Readonly<Record<string, unknown>>): boolean {
  if (!params || typeof params !== 'object') return false
  if (action === RPC_METHOD.SETTINGS_SAVE) {
    const values = params.values
    return Boolean(values && typeof values === 'object' && (values as Record<string, unknown>).safetyMode === 'bypass')
  }
  if (action === RPC_METHOD.BOT_UPDATE) {
    return params.safetyMode === 'bypass'
  }
  if (action === RPC_METHOD.AGENT_CREATE) {
    return params.safetyMode === 'bypass' || params.defaultSafetyMode === 'bypass'
  }
  if (action === RPC_METHOD.AGENT_SET_CONFIG) {
    return (params.configId === 'mode' || params.configId === 'safetyMode') && params.value === 'bypass'
  }
  if (action === RPC_METHOD.TASK_CHANGE) {
    const fields = params.fields as Record<string, unknown> | undefined
    const recurrence = params.recurrence as Record<string, unknown> | undefined
    return params.runNowSafetyMode === 'bypass' || fields?.launchSafetyMode === 'bypass' || recurrence?.launchSafetyMode === 'bypass'
  }
  if (action === RPC_METHOD.NODE_CALL) {
    const input = params.input as Record<string, unknown> | undefined
    return input?.op === 'delegate' && input.safetyMode === 'bypass'
  }
  return false
}

const MANAGED_CREATE_ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  'title',
  'description',
  'acceptance',
  'priority',
  'planned',
  'due',
  'tags',
  'parent',
  'depends',
  'assigneeBotId'
])

function hasDisallowedManagedTaskCommandTopLevelParams(
  params: Readonly<Record<string, unknown>>
): boolean {
  return (
    params.at !== undefined ||
    params.minutes !== undefined ||
    params.recurrence !== undefined ||
    params.keepCurrentInstance !== undefined ||
    params.endRecurrence !== undefined ||
    params.runNowSafetyMode !== undefined ||
    params.runNowNativeLaunchMode !== undefined ||
    params.sessionId !== undefined ||
    params.sessionSnapshot !== undefined
  )
}

function isManagedAgentAllowedTaskCreate(params?: Readonly<Record<string, unknown>>): boolean {
  if (!params || typeof params !== 'object') return false
  if (params.action !== 'create') return false
  if (params.id !== undefined || params.version !== undefined) return false
  if (hasDisallowedManagedTaskCommandTopLevelParams(params)) return false
  const rawFields = params.fields
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) return false
  const fields = rawFields as Record<string, unknown>
  if (typeof fields.title !== 'string' || fields.title.trim().length === 0) return false
  const presentKeys = Object.keys(fields).filter((k) => fields[k] !== undefined)
  return presentKeys.every((k) => MANAGED_CREATE_ALLOWED_FIELDS.has(k))
}

function isManagedAgentAllowedTaskChange(params?: Readonly<Record<string, unknown>>): boolean {
  if (!params || typeof params !== 'object') return false
  if (params.action === 'comment') return true
  if (params.action !== 'edit') return false
  if (hasDisallowedManagedTaskCommandTopLevelParams(params)) {
    return false
  }
  const rawFields = params.fields
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) return false
  const fields = rawFields as Record<string, unknown>
  const presentKeys = Object.keys(fields).filter((k) => fields[k] !== undefined)
  return (
    presentKeys.length === 1 &&
    presentKeys[0] === 'title' &&
    typeof fields.title === 'string' &&
    fields.title.trim().length > 0
  )
}

function authorizeManagedAgent(ctx: AuthzContext, effectiveRule: AuthzActionRule): AuthzDecision {
  const { subject, action, params, resource } = ctx
  if (subject.kind !== 'managed_agent') return deny('MANAGED_AGENT_DENIED', 'Invalid managed agent subject')

  if (action.startsWith('task.')) {
    if (!subject.sessionId?.trim()) {
      return deny('MANAGED_AGENT_DENIED', 'Managed agent lacks verified session identity for task access')
    }
    if (action === RPC_METHOD.TASK_LIST) {
      return allow('Managed agent may list tasks visible to its own session')
    }
    if (action === RPC_METHOD.TASK_CHANGE) {
      if (params?.action === 'create') {
        const isLeafWorker =
          subject.isLeafWorker === true ||
          (!subject.botId && !subject.isGenuineBotCaller && Boolean(subject.workerOwner))
        if (isLeafWorker) {
          return deny('MANAGED_AGENT_DENIED', 'Leaf worker session cannot create tasks')
        }
        if (subject.isSideChat === true) {
          return deny('MANAGED_AGENT_DENIED', 'Side-chat session cannot create tasks')
        }
        if (isManagedAgentAllowedTaskCreate(params)) {
          return allow('Managed agent may create plain todo draft tasks')
        }
        return deny(
          'MANAGED_AGENT_DENIED',
          'Managed agent can only create plain todo draft tasks without schedule or safety overrides'
        )
      }
      if (isManagedAgentAllowedTaskChange(params)) {
        return allow('Managed agent may rename title or add comment on tasks visible to its own session')
      }
    }
    return deny('MANAGED_AGENT_DENIED', `Managed agent cannot invoke ${action}`)
  }

  if (
    action.startsWith('daemon.') ||
    action.startsWith('hub.') ||
    action.startsWith('lan.') ||
    action.startsWith('evolution.') ||
    MANAGED_AGENT_ALWAYS_DENIED.has(action)
  ) {
    return deny('MANAGED_AGENT_DENIED', `Managed agent cannot invoke ${action}`)
  }

  if (action === RPC_METHOD.MEMORY && ['repair', 'review', 'restore'].includes(String(params?.action))) {
    return deny('MANAGED_AGENT_DENIED', 'Memory repairs require a personal workbench')
  }

  if (
    action === RPC_METHOD.AGENT_PLUGINS &&
    (params?.action === 'installLink' ||
      params?.action === 'installPackage' ||
      params?.action === 'uninstall' ||
      params?.action === 'checkUpdates' ||
      params?.action === 'installCli' ||
      params?.action === 'installOnline' ||
      params?.action === 'reload')
  ) {
    return deny('MANAGED_AGENT_DENIED', 'Managed agent cannot install, update, reload, or uninstall agent plugins')
  }

  if (effectiveRule.requestsBypass || isBypassRequestedByParams(action, params)) {
    return deny('BYPASS_DENIED', 'Managed agent cannot request bypass safety mode', 'bypass')
  }

  const isGenuineBot = subject.isGenuineBotCaller === true

  if (action === RPC_METHOD.WORKSPACE_REMOVE) {
    if (!isGenuineBot) {
      return deny('MANAGED_AGENT_DENIED', 'Leaf worker session cannot remove workspace')
    }
    if (resource?.isMainWorktree === true) {
      return deny('MANAGED_AGENT_DENIED', 'Managed agent cannot remove main worktree workspace')
    }
  }

  if (MANAGED_AGENT_BOT_ONLY_SESSION_OPS.has(action)) {
    if (!isGenuineBot) {
      return deny('MANAGED_AGENT_DENIED', 'Leaf worker session cannot control or terminate sessions')
    }
    const createdBy = resource?.createdBySessionId ?? subject.targetSessionCreatedBy
    if (subject.sessionId && createdBy !== subject.sessionId) {
      return deny('MANAGED_AGENT_DENIED', 'Bot session cannot control unrelated session')
    }
  }

  if (!isGenuineBot && MANAGED_AGENT_BOT_ONLY_SPAWN_OPS.has(action)) {
    return deny('MANAGED_AGENT_DENIED', 'Leaf worker session cannot spawn child sessions or workers')
  }

  return allow('Managed agent within allowed session boundary')
}

function authorizeRemoteDevice(ctx: AuthzContext, effectiveRule: AuthzActionRule): AuthzDecision {
  const { subject, action } = ctx
  if (subject.kind !== 'remote_device') return deny('DEVICE_DENIED', 'Invalid remote device subject')
  if (subject.trusted === false) {
    return deny('DEVICE_DENIED', 'Device authorization is inactive or revoked')
  }
  if (effectiveRule.access === 'sync_tasks') {
    return deny('PEER_DENIED', `Action ${action} is restricted to peer-to-peer sync`, 'syncTasks')
  }
  if (action === RPC_METHOD.AGENT_HOOK || effectiveRule.access === 'local_only') {
    return deny('LOCAL_ONLY', `Action ${action} is restricted to local host`, 'local_only')
  }
  return allow('Authorized personal device')
}

function authorizePeerNode(ctx: AuthzContext, effectiveRule: AuthzActionRule): AuthzDecision {
  const { subject, action } = ctx
  if (subject.kind !== 'peer_node') return deny('PEER_DENIED', 'Invalid peer node subject')
  if (subject.trusted === false) {
    return deny('PEER_DENIED', 'Peer node authorization is inactive or revoked')
  }
  if (action === RPC_METHOD.NODE_CALL && effectiveRule.access !== 'sync_tasks') {
    return deny('PEER_DENIED', 'Transitive multi-hop peer forwarding is forbidden')
  }
  if (action === RPC_METHOD.AGENT_HOOK || effectiveRule.access === 'local_only') {
    return deny('LOCAL_ONLY', `Action ${action} is restricted to local host`, 'local_only')
  }
  if (effectiveRule.access === 'sync_tasks') {
    if (subject.syncTasks === true) {
      return allow('Peer taskSync granted')
    }
    return deny('PEER_DENIED', 'Peer taskSync is not enabled', 'syncTasks')
  }
  return allow('Authorized personal peer')
}

/**
 * Pure unified authorization engine for all Harbors entrypoints (ADR-0021).
 * Default-deny / fail-closed for any unknown method, unknown sub-action, or missing policy.
 */
export function authorizeAction(ctx: AuthzContext): AuthzDecision {
  if (!ctx || !ctx.subject || typeof ctx.action !== 'string' || !ctx.action) {
    return deny('POLICY_MISSING', 'Missing authorization context or action')
  }

  const baseRule = lookupRule(ctx.action)
  if (!baseRule) {
    return deny('POLICY_MISSING', `No authorization policy registered for action: ${ctx.action}`)
  }

  let effectiveRule: AuthzActionRule = baseRule
  if (baseRule.access === 'composite') {
    const resolved = resolveCompositeSubAction(ctx.action, ctx.params)
    if (!resolved) {
      return deny(
        'POLICY_MISSING',
        `Unknown or missing sub-action for composite action: ${ctx.action}`
      )
    }
    effectiveRule = resolved.rule
  }

  switch (ctx.subject.kind) {
    case 'local_admin': {
      if (ctx.subject.clientKind === 'hook' && ctx.action !== RPC_METHOD.AGENT_HOOK) {
        return deny('LOCAL_ONLY', 'Hook connections may only invoke agent.hook', 'local_only')
      }
      return allow('Authorized for local admin')
    }
    case 'managed_agent':
      return authorizeManagedAgent(ctx, effectiveRule)
    case 'remote_device':
      return authorizeRemoteDevice(ctx, effectiveRule)
    case 'peer_node':
      return authorizePeerNode(ctx, effectiveRule)
    default:
      return deny('POLICY_MISSING', 'Unknown authorization subject kind')
  }
}

export function createDefaultAuthzPort(): AuthzPort {
  return {
    authorize: authorizeAction
  }
}
