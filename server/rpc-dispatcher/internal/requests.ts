import {
  createHarborError,
  createTrace,
  RPC_METHOD,
  RPC_POLICIES,
  validateRpcParams,
  type AuthzContext,
  type AuthzPort,
  type DiagnosticsSnapshot,
  type HarborError,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
  type SecurityAuditPort
} from '@harbor/contracts'
import type { RuntimeDiagnostics } from '@harbor/core'
import { authorizeAction } from '../../auth/index.js'

import { managementView, remoteView } from './management-view.js'

export interface Peer {
  readonly localAdminSource?: boolean
  readonly managedAgent?: boolean
  readonly managedSessionId?: string
  readonly id?: string
  readonly deviceId?: string
  readonly trusted?: boolean
  readonly clientKind?: string
  readonly recheckAuthorization?: (
    action: string,
    params: Readonly<Record<string, unknown>> | undefined,
    options?: {
      readonly authz?: AuthzPort
      readonly securityAudit?: SecurityAuditPort
      readonly resource?: AuthzContext['resource']
    }
  ) => HarborError | undefined
}

export function canAuthorizeDirectory(conn: Peer) {
  return !conn.managedAgent && !conn.managedSessionId && conn.trusted !== false &&
    (conn.clientKind === 'frontend' || conn.clientKind === 'remote')
}

export function endpoint(conn: Peer): 'client' | 'device' | 'cli' {
  if (conn.deviceId !== undefined || conn.clientKind === 'remote') return 'device'
  return conn.clientKind === 'cli' ? 'cli' : 'client'
}

/**
 * Re-verify the caller's live effective permissions at an async commit point (SEC-02).
 * Prevents TOCTOU privilege execution if a device/peer is revoked while
 * an async request is awaiting audit persistence or upstream work.
 */
export function recheckAuthorization(
  conn: Peer,
  action: string,
  params: unknown,
  options?: {
    readonly authz?: AuthzPort
    readonly securityAudit?: SecurityAuditPort
    readonly resource?: AuthzContext['resource']
  }
): HarborError | undefined {
  const paramsRecord = asParamsRecord(params)
  if (conn.recheckAuthorization) {
    const liveDenied = conn.recheckAuthorization(action, paramsRecord, options)
    if (liveDenied) return liveDenied
  }
  const source = endpoint(conn)
  if (source === 'device') {
    const deviceId = conn.deviceId ?? conn.id ?? 'remote'
    if (options?.securityAudit?.isDeviceRevoked(deviceId)) {
      return createHarborError('UNAUTHORIZED', 'Device authorization revoked')
    }
    const subject: AuthzContext['subject'] = {
      kind: 'remote_device',
      deviceId,
      trusted: conn.trusted !== false
    }
    const authorize = options?.authz ? (ctx: AuthzContext) => options.authz!.authorize(ctx) : authorizeAction
    const decision = authorize({
      subject,
      action,
      params: paramsRecord,
      ...(options?.resource ? { resource: options.resource } : {})
    })
    if (!decision.allowed) {
      return createHarborError(
        'UNAUTHORIZED',
        decision.code === 'LOCAL_ONLY' ? 'Local access required' : decision.reason
      )
    }
    return undefined
  }
  const authorize = options?.authz ? (ctx: AuthzContext) => options.authz!.authorize(ctx) : authorizeAction
  const decision = authorize({
    subject: {
      kind: 'local_admin',
      clientKind: conn.clientKind === 'cli' || conn.clientKind === 'hook' ? conn.clientKind : 'frontend'
    },
    action,
    params: paramsRecord,
    ...(options?.resource ? { resource: options.resource } : {})
  })
  if (!decision.allowed) {
    return createHarborError(
      'UNAUTHORIZED',
      decision.code === 'LOCAL_ONLY' ? 'Local access required' : decision.reason
    )
  }
  return undefined
}

export function localAdmin(conn: Peer) {
  return conn.localAdminSource === true && conn.deviceId === undefined && conn.trusted !== false &&
    !conn.managedAgent && !conn.managedSessionId && (conn.clientKind === 'frontend' || conn.clientKind === 'cli')
}

function identifier(params: unknown, name: string) {
  if (!params || typeof params !== 'object') return undefined
  const value = (params as Record<string, unknown>)[name]
  return typeof value === 'string' ? value : undefined
}

function asParamsRecord(params: unknown): Record<string, unknown> | undefined {
  return valueIsPlainObject(params) ? params : undefined
}

function valueIsPlainObject(params: unknown): params is Record<string, unknown> {
  return Boolean(params && typeof params === 'object' && !Array.isArray(params))
}

export function guardRequests<C extends Peer>(
  diagnostics: Readonly<RuntimeDiagnostics>,
  runtime: () => DiagnosticsSnapshot['runtime'],
  dispatch: (conn: C, request: RpcRequest) => Promise<RpcResponse>,
  authz?: AuthzPort
) {
  const authorize = authz ? (ctx: AuthzContext) => authz.authorize(ctx) : authorizeAction
  return async function guarded(conn: C, request: RpcRequest): Promise<RpcResponse> {
    const { method, id, params } = request
    if (!Object.hasOwn(RPC_POLICIES, method)) {
      return { id, error: createHarborError('NOT_FOUND', 'Unknown RPC method') }
    }
    const policy = RPC_POLICIES[method as RpcMethod]
    const source = endpoint(conn)
    const local = localAdmin(conn)
    const input = asParamsRecord(params)
    const management = method === 'hub.manage' || method === 'hub.status' || method === 'node.manage' || method === 'node.status'
    const localOnly = !local && management && (
      (input?.action === 'setDirect' && input.enabled === true) || input?.action === 'setInviteHost' ||
      ((input?.action === 'invite' || input?.action === 'createInvite') &&
        (input.hubId !== 'official' || input.kind === 'node' || method === 'node.manage'))
    )
    const subject: AuthzContext['subject'] =
      source === 'device'
        ? {
            kind: 'remote_device',
            deviceId: conn.deviceId ?? conn.id ?? 'remote',
            trusted: conn.trusted !== false
          }
        : {
            kind: 'local_admin',
            clientKind: conn.clientKind === 'cli' || conn.clientKind === 'hook' ? conn.clientKind : 'frontend'
          }
    const authzDecision = authorize({
      subject,
      action: method,
      params: asParamsRecord(params)
    })
    const rejection = !authzDecision.allowed
      ? createHarborError(
          'UNAUTHORIZED',
          authzDecision.code === 'LOCAL_ONLY' ? 'Local access required' : authzDecision.reason
        )
      : !validateRpcParams(method as RpcMethod, params)
        ? createHarborError('INVALID_ARGUMENT', 'Invalid RPC parameters')
        : undefined

    // Reading the ring must never change its cursor, including failed reads.
    if (method === RPC_METHOD.DIAGNOSTICS_READ) {
      if (rejection) return { id, error: rejection }
      const page = diagnostics.read((params ?? {}) as { after?: number; limit?: number })
      const snapshot = { ...page, runtime: runtime() } satisfies DiagnosticsSnapshot
      return { id, result: local ? snapshot : remoteView(snapshot) }
    }

    const trace = createTrace(request.trace)
    const ids = {
      name: method,
      rpcId: id,
      connectionId: conn.id,
      workspaceId: identifier(params, 'workspaceId'),
      sessionId: identifier(params, 'sessionId'),
      approvalId: method === RPC_METHOD.AGENT_APPROVE ? identifier(params, 'requestId') : undefined
    }
    return diagnostics.run(trace, async () => {
      const started = performance.now()
      diagnostics.record({ ...ids, source, target: 'server', phase: 'received' })
      let response: RpcResponse
      if (rejection) {
        response = { id, error: rejection }
      } else if (localOnly) {
        response = { id, error: createHarborError('UNAUTHORIZED', 'Local access required') }
      } else {
        try {
          diagnostics.record({ ...ids, source: 'server', target: 'service', phase: 'dispatched' })
          response = await dispatch(conn, request)
          if (management) response = managementView(response, local)
        } catch {
          response = {
            id,
            error: policy.readonly
              ? createHarborError('INTERNAL', 'Request failed')
              : createHarborError('OUTCOME_UNKNOWN', 'Request outcome unknown. Check current state before retrying.')
          }
        }
      }
      const code = response.error?.code
      diagnostics.record({
        ...ids,
        source: 'server',
        target: source,
        phase: code ? 'failed' : 'completed',
        durationMs: performance.now() - started,
        code,
        outcome: code === 'OUTCOME_UNKNOWN' ? 'unknown' : code === 'CANCELLED' ? 'cancelled' : code ? 'error' : 'ok'
      })
      return { ...response, trace }
    })
  }
}
