import {
  createHarborError, createTrace, RPC_METHOD, RPC_POLICIES, validateRpcParams,
  type AuthzContext, type AuthzPort, type DeviceCapability, type DiagnosticsSnapshot,
  type RpcMethod, type RpcRequest, type RpcResponse
} from '@harbor/contracts'
import type { RuntimeDiagnostics } from '@harbor/core'
import { authorizeAction } from '../../auth/index.js'

export interface Peer {
  readonly id?: string
  readonly deviceId?: string
  readonly multiHost?: boolean
  readonly deviceCapabilities?: Partial<Record<DeviceCapability, boolean>>
  readonly clientKind?: string
}

export function endpoint(conn: Peer): 'client' | 'device' | 'cli' {
  if (conn.deviceId !== undefined || conn.clientKind === 'remote') return 'device'
  return conn.clientKind === 'cli' ? 'cli' : 'client'
}

function identifier(params: unknown, name: string) {
  if (!params || typeof params !== 'object') return undefined
  const value = (params as Record<string, unknown>)[name]
  return typeof value === 'string' ? value : undefined
}

function asParamsRecord(params: unknown): Record<string, unknown> | undefined {
  return params && typeof params === 'object' && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : undefined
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
    const subject: AuthzContext['subject'] =
      source === 'device'
        ? {
            kind: 'remote_device',
            deviceId: conn.deviceId ?? conn.id ?? 'remote',
            ...(conn.deviceCapabilities !== undefined
              ? { capabilities: conn.deviceCapabilities }
              : {
                  multiHost: conn.multiHost === true,
                  // M2.1 legacyCompatibilityBridge: switch to strict default capabilities in M2.3
                  legacyCompatibilityBridge: true
                })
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
      return { id, result: { ...page, runtime: runtime() } satisfies DiagnosticsSnapshot }
    }

    const trace = createTrace(request.trace)
    const ids = {
      name: method, rpcId: id, connectionId: conn.id,
      workspaceId: identifier(params, 'workspaceId'), sessionId: identifier(params, 'sessionId'),
      approvalId: method === RPC_METHOD.AGENT_APPROVE ? identifier(params, 'requestId') : undefined
    }
    return diagnostics.run(trace, async () => {
      const started = performance.now()
      diagnostics.record({ ...ids, source, target: 'server', phase: 'received' })
      let response: RpcResponse
      if (rejection) {
        response = { id, error: rejection }
      } else {
        try {
          diagnostics.record({ ...ids, source: 'server', target: 'service', phase: 'dispatched' })
          response = await dispatch(conn, request)
        } catch {
          response = { id, error: policy.readonly
            ? createHarborError('INTERNAL', 'Request failed')
            : createHarborError('OUTCOME_UNKNOWN', 'Request outcome unknown. Check current state before retrying.') }
        }
      }
      const code = response.error?.code
      diagnostics.record({
        ...ids, source: 'server', target: source, phase: code ? 'failed' : 'completed',
        durationMs: performance.now() - started, code,
        outcome: code === 'OUTCOME_UNKNOWN' ? 'unknown' : code === 'CANCELLED' ? 'cancelled' : code ? 'error' : 'ok'
      })
      return { ...response, trace }
    })
  }
}
