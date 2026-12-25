import {
  computeEffectiveCapabilities,
  NON_RPC_AUTHZ_RULES,
  normalizeDeviceCapabilities,
  peerGrantToCapabilities,
  resolveCompositeSubAction,
  RPC_METHOD,
  RPC_POLICIES,
  type AuthzActionRule,
  type AuthzContext,
  type AuthzDecision,
  type AuthzPort,
  type AuthzSubject,
  type DeviceCapabilities,
  type DeviceCapability,
  type RpcMethod
} from '@harbor/contracts'

const BYPASS_ALLOWED_SESSION_ACTIONS: ReadonlySet<string> = new Set([
  RPC_METHOD.SESSION_STOP,
  RPC_METHOD.AGENT_HIBERNATE,
  RPC_METHOD.WORKER_STOP,
  RPC_METHOD.AGENT_UNSUBSCRIBE,
  RPC_METHOD.TERMINAL_DETACH
])

const BYPASS_BLOCKED_ON_BYPASS_SESSION: ReadonlySet<string> = new Set([
  RPC_METHOD.AGENT_SEND_TURN,
  RPC_METHOD.AGENT_QUEUE,
  RPC_METHOD.WORKER_SEND,
  RPC_METHOD.AGENT_SET_CONFIG,
  'pty.write',
  'pty.fencedWrite'
])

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
  'http.localImage',
  'http.pluginAsset'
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

/**
 * Helper check for switching into dangerous `bypass` safety mode.
 * Exposed for M2.3 confirmation UX wiring without widening current permissions.
 */
export function checkDangerousBypassSwitch(input: {
  readonly subject: AuthzSubject
  readonly targetSafetyMode?: string
  readonly confirmDangerousBypass?: boolean
  readonly viaPhone?: boolean
}): AuthzDecision {
  if (input.targetSafetyMode !== 'bypass') {
    return allow('Target safety mode is not bypass')
  }
  switch (input.subject.kind) {
    case 'local_admin':
      if (input.confirmDangerousBypass === true || input.subject.confirmDangerousBypass === true) {
        return allow('Local admin explicitly confirmed dangerous bypass mode')
      }
      return deny(
        'BYPASS_DENIED',
        'Switching to bypass mode requires explicit confirmDangerousBypass confirmation',
        'bypass'
      )
    case 'remote_device':
      if (input.subject.fullTrust === true && input.confirmDangerousBypass === true) {
        return allow('Trusted device explicitly confirmed dangerous bypass mode')
      }
      return deny('BYPASS_DENIED', 'Remote devices cannot enable or switch to bypass mode without confirmation', 'bypass')
    case 'managed_agent':
      return deny('BYPASS_DENIED', 'Managed agent processes cannot enable or switch to bypass mode', 'bypass')
    case 'peer_node':
      if (input.viaPhone === true || input.subject.viaPhone === true) {
        return deny('BYPASS_DENIED', 'Proxied remote devices cannot enable bypass mode via peer link', 'bypass')
      }
      if (input.confirmDangerousBypass === true || input.subject.confirmDangerousBypass === true) {
        return allow('Peer node bypass explicitly confirmed by local policy')
      }
      return deny(
        'BYPASS_DENIED',
        'Peer bypass mode requires explicit confirmDangerousBypass confirmation',
        'bypass'
      )
  }
}

function checkCapabilitiesAgainstRule(
  caps: DeviceCapabilities,
  rule: AuthzActionRule,
  action: string,
  ctx: AuthzContext
): AuthzDecision {
  // Special case: high-risk or unknown approval requires approvalHighRisk (denying is allowed with approvalStandard).
  if (action === RPC_METHOD.AGENT_APPROVE) {
    const risk = ctx.resource?.approvalRisk ?? (typeof ctx.params?.risk === 'string' ? ctx.params.risk : undefined)
    const isHighOrUnknown = risk === 'high' || risk === 'unknown'
    const isAllow = ctx.params?.decision !== 'deny'
    if (isHighOrUnknown && isAllow) {
      if (caps.approvalHighRisk) return allow()
      return deny(
        'CAPABILITY_DENIED',
        risk === 'unknown'
          ? 'Unknown-risk tool approval requires approvalHighRisk capability'
          : 'High-risk tool approval requires approvalHighRisk capability',
        'approvalHighRisk'
      )
    }
    if (!isAllow) {
      if (caps.approvalStandard || caps.approvalHighRisk) return allow()
      return deny('CAPABILITY_DENIED', 'Tool approval requires approvalStandard capability', 'approvalStandard')
    }
    if (caps.approvalStandard) return allow()
    return deny('CAPABILITY_DENIED', 'Tool approval requires approvalStandard capability', 'approvalStandard')
  }

  if (rule.allOfCapabilities && rule.allOfCapabilities.length > 0) {
    for (const reqCap of rule.allOfCapabilities) {
      if (!caps[reqCap]) {
        return deny(
          reqCap === 'multiHost' ? 'MULTI_HOST_DENIED' : 'CAPABILITY_DENIED',
          `Missing required capability: ${reqCap}`,
          reqCap
        )
      }
    }
    return allow()
  }

  if (rule.anyOfCapabilities && rule.anyOfCapabilities.length > 0) {
    if (rule.anyOfCapabilities.some((cap) => caps[cap])) {
      return allow()
    }
    return deny(
      'CAPABILITY_DENIED',
      `Requires one of capabilities: ${rule.anyOfCapabilities.join(', ')}`,
      rule.capability ?? rule.anyOfCapabilities[0]
    )
  }

  if (rule.capability) {
    const reqCap: DeviceCapability = rule.capability
    if (caps[reqCap]) return allow()
    return deny(
      reqCap === 'multiHost' ? 'MULTI_HOST_DENIED' : 'CAPABILITY_DENIED',
      `Missing required capability: ${reqCap}`,
      reqCap
    )
  }

  return deny('POLICY_MISSING', `Incomplete capability rule for action: ${action}`)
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

  if (
    action === RPC_METHOD.AGENT_PLUGINS &&
    (params?.action === 'installLink' ||
      params?.action === 'installPackage' ||
      params?.action === 'uninstall' ||
      params?.action === 'checkUpdates' ||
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

  return allow('Managed agent within existing M2.1 boundary')
}

function authorizeRemoteDevice(ctx: AuthzContext, effectiveRule: AuthzActionRule): AuthzDecision {
  const { subject, action, params, resource } = ctx
  if (subject.kind !== 'remote_device') return deny('CAPABILITY_DENIED', 'Invalid remote device subject')

  if (effectiveRule.access === 'sync_tasks') {
    return deny('PEER_DENIED', `Action ${action} is restricted to peer-to-peer sync`, 'syncTasks')
  }
  if (action === RPC_METHOD.AGENT_HOOK) return deny('LOCAL_ONLY', 'Agent hooks require a local hook connection', 'local_only')
  if (subject.fullTrust === true) return allow('Confirmed personal device')
  if (effectiveRule.access === 'local_only') {
    return deny('LOCAL_ONLY', `Action ${action} is restricted to local host`, 'local_only')
  }

  // Bypass safety mode boundary for remote devices (always fail-closed).
  if (effectiveRule.requestsBypass || isBypassRequestedByParams(action, params)) {
    return deny('BYPASS_DENIED', 'Remote devices cannot create or switch to bypass mode', 'bypass')
  }

  if (resource?.safetyMode === 'bypass') {
    if (BYPASS_ALLOWED_SESSION_ACTIONS.has(action) || !effectiveRule.isWrite) {
      // Allowed: viewing or interrupting a bypass session (subject to capability check below).
    } else if (
      BYPASS_BLOCKED_ON_BYPASS_SESSION.has(action) ||
      (action === RPC_METHOD.AGENT_APPROVE && params?.decision !== 'deny')
    ) {
      return deny(
        'BYPASS_DENIED',
        `Remote devices may only view or interrupt bypass sessions; ${action} is forbidden`,
        'bypass'
      )
    }
  }

  const caps = normalizeDeviceCapabilities(subject.capabilities)
  return checkCapabilitiesAgainstRule(caps, effectiveRule, action, ctx)
}

function authorizePeerNode(ctx: AuthzContext, effectiveRule: AuthzActionRule): AuthzDecision {
  const { subject, action, params, resource } = ctx
  if (subject.kind !== 'peer_node') return deny('PEER_DENIED', 'Invalid peer node subject')

  const viaPhone = ctx.viaPhone === true || subject.viaPhone === true

  if (action === RPC_METHOD.AGENT_HOOK) return deny('LOCAL_ONLY', 'Agent hooks require a local hook connection', 'local_only')
  if (subject.fullTrust === true && effectiveRule.access !== 'sync_tasks') return allow('Confirmed personal peer')

  if (effectiveRule.access === 'local_only') {
    return deny('LOCAL_ONLY', `Action ${action} is restricted to local host`, 'local_only')
  }

  if (effectiveRule.access === 'sync_tasks') {
    if (subject.peerGrant?.grant === 'write' && subject.peerGrant?.syncTasks === true) {
      return allow('Peer taskSync granted')
    }
    return deny('PEER_DENIED', 'Peer taskSync is not enabled', 'syncTasks')
  }

  // Strict trusted source-host proxy mode (legacy v2 compatibility bypass removed in M2.5):
  // TargetPeerGrant + TargetResourcePolicy form the hard ceiling, intersected with
  // SourceForwardPolicy and explicit delegatedCapabilities.
  // Any missing layer or missing delegatedCapabilities fails closed (never expands permissions).
  if (!subject.peerGrant) {
    return deny('PEER_DENIED', 'Missing peerGrant for peer_node authorization')
  }

  if (viaPhone && (effectiveRule.requestsBypass || isBypassRequestedByParams(action, params))) {
    return deny('BYPASS_DENIED', 'Proxied remote devices cannot enable bypass mode', 'bypass')
  }
  if (viaPhone && resource?.safetyMode === 'bypass' && BYPASS_BLOCKED_ON_BYPASS_SESSION.has(action)) {
    return deny('BYPASS_DENIED', 'Proxied remote devices cannot mutate or message bypass sessions', 'bypass')
  }

  const targetPeerCaps = peerGrantToCapabilities(subject.peerGrant)
  if (!subject.delegatedCapabilities) {
    return deny(
      'PEER_DENIED',
      'Missing delegatedCapabilities from peer host; conservatively denied (no version-based privilege expansion)'
    )
  }

  const effectiveCaps = computeEffectiveCapabilities({
    deviceGrant: subject.delegatedCapabilities,
    sourceForwardPolicy: subject.sourceForwardPolicy,
    targetPeerGrant: targetPeerCaps,
    targetResourcePolicy: subject.targetResourcePolicy
  })

  if (effectiveRule.requestsBypass || isBypassRequestedByParams(action, params)) {
    const bypassCheck = checkDangerousBypassSwitch({
      subject,
      targetSafetyMode: 'bypass',
      confirmDangerousBypass: ctx.confirmDangerousBypass,
      viaPhone
    })
    if (!bypassCheck.allowed) return bypassCheck
  }

  return checkCapabilitiesAgainstRule(effectiveCaps, effectiveRule, action, ctx)
}

/**
 * Pure unified authorization engine for all Harbors entrypoints.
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
    authorize: authorizeAction,
    canSwitchBypass: checkDangerousBypassSwitch
  }
}
