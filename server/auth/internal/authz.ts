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
    return fields?.launchSafetyMode === 'bypass' || recurrence?.launchSafetyMode === 'bypass'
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
      return deny('BYPASS_DENIED', 'Remote devices cannot enable or switch to bypass mode', 'bypass')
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
  // Special case: high-risk approval requires approvalHighRisk (denying high-risk is allowed with approvalStandard).
  if (action === RPC_METHOD.AGENT_APPROVE) {
    const isHighRisk = ctx.resource?.approvalRisk === 'high' || ctx.params?.risk === 'high'
    const isAllow = ctx.params?.decision !== 'deny'
    if (isHighRisk && isAllow) {
      if (caps.approvalHighRisk) return allow()
      return deny('CAPABILITY_DENIED', 'High-risk tool approval requires approvalHighRisk capability', 'approvalHighRisk')
    }
    if (isHighRisk && !isAllow) {
      if (caps.approvalStandard || caps.approvalHighRisk) return allow()
      return deny('CAPABILITY_DENIED', 'Tool approval requires approvalStandard capability', 'approvalStandard')
    }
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

function authorizeManagedAgent(ctx: AuthzContext, effectiveRule: AuthzActionRule): AuthzDecision {
  const { subject, action, params, resource } = ctx
  if (subject.kind !== 'managed_agent') return deny('MANAGED_AGENT_DENIED', 'Invalid managed agent subject')

  if (
    action.startsWith('task.') ||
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
    (params?.action === 'installLink' || params?.action === 'uninstall')
  ) {
    return deny('MANAGED_AGENT_DENIED', 'Managed agent cannot install or uninstall agent plugins')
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

  if (effectiveRule.access === 'local_only') {
    return deny('LOCAL_ONLY', `Action ${action} is restricted to local host`, 'local_only')
  }
  if (effectiveRule.access === 'sync_tasks') {
    return deny('PEER_DENIED', `Action ${action} is restricted to peer-to-peer sync`, 'syncTasks')
  }

  const isLegacyBridge = subject.legacyCompatibilityBridge === true && subject.capabilities == null

  // Bypass safety mode boundary for remote devices (always fail-closed, never bypassed
  // even under M2.1 legacyCompatibilityBridge).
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

  if (isLegacyBridge) {
    // Legacy compatibility bridge (M2.1 -> M2.3 transition):
    // Does NOT expand permissions beyond existing browser-e2ee/requests stricter intersection.
    // Specifically: local-only RPCs (including memory.manage and workspace.directories) are
    // denied unless multiHost && (node.status | node.call).
    if (Object.hasOwn(RPC_POLICIES, action)) {
      const legacyPolicy = RPC_POLICIES[action as RpcMethod]
      if (legacyPolicy.permission === 'local') {
        const allowMultiHostNode =
          subject.multiHost === true &&
          (action === RPC_METHOD.NODE_STATUS || action === RPC_METHOD.NODE_CALL)
        if (!allowMultiHostNode) {
          return deny('LOCAL_ONLY', `Action ${action} requires local host access`, 'local_only')
        }
      }
      if (action === RPC_METHOD.NODE_CALL && subject.multiHost !== true) {
        return deny('MULTI_HOST_DENIED', 'Cross-host calls require multiHost permission', 'multiHost')
      }
    }
    return allow('Allowed via M2.1 legacyCompatibilityBridge (scheduled for strict default capabilities in M2.3)')
  }

  const caps = normalizeDeviceCapabilities(subject.capabilities)
  return checkCapabilitiesAgainstRule(caps, effectiveRule, action, ctx)
}

function authorizePeerNode(ctx: AuthzContext, effectiveRule: AuthzActionRule): AuthzDecision {
  const { subject, action, params, resource } = ctx
  if (subject.kind !== 'peer_node') return deny('PEER_DENIED', 'Invalid peer node subject')

  const viaPhone = ctx.viaPhone === true || subject.viaPhone === true

  if (effectiveRule.access === 'local_only') {
    return deny('LOCAL_ONLY', `Action ${action} is restricted to local host`, 'local_only')
  }

  if (effectiveRule.access === 'sync_tasks') {
    if (subject.peerGrant?.syncTasks === true) {
      return allow('Peer taskSync granted')
    }
    return deny('PEER_DENIED', 'Peer taskSync is not enabled', 'syncTasks')
  }

  // Legacy M2.1 compatibility bridge for pairingVersion 2 peer links before M2.3/M2.4 persist PeerEffectiveGrant.
  // Never expands permissions beyond existing node-workbench rules.
  if (subject.legacyCompatibilityBridge === true && !subject.peerGrant) {
    if (action === RPC_METHOD.AGENT_PLUGINS && (params?.action === 'installLink' || params?.action === 'uninstall')) {
      return deny('LOCAL_ONLY', 'Plugin link mount/uninstall is local-only', 'local_only')
    }
    if (action === RPC_METHOD.NODE_MANAGE || action.startsWith('daemon.') || action.startsWith('hub.') || action.startsWith('lan.')) {
      return deny('LOCAL_ONLY', `Action ${action} is local-only`, 'local_only')
    }
    if (viaPhone) {
      if (effectiveRule.requestsBypass || isBypassRequestedByParams(action, params)) {
        return deny('BYPASS_DENIED', 'Proxied remote devices cannot enable bypass mode', 'bypass')
      }
      if (resource?.safetyMode === 'bypass' && BYPASS_BLOCKED_ON_BYPASS_SESSION.has(action)) {
        return deny('BYPASS_DENIED', 'Proxied remote devices cannot send/configure bypass sessions', 'bypass')
      }
    }
    return allow('Allowed via M2.1 peer legacyCompatibilityBridge (scheduled for strict PeerEffectiveGrant in M2.3)')
  }

  // Strict trusted source-host proxy mode:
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
