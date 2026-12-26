import { describe, expect, it } from 'vitest'
import {
  COMPOSITE_RPC_METHODS,
  NON_RPC_AUTHZ_ACTIONS,
  NON_RPC_AUTHZ_RULES,
  RPC_METHOD,
  RPC_POLICIES,
  WS_CLOSE_CODES,
  isValidAuthzActionRule,
  validateRpcPolicyCompleteness,
  type AuthzActionRule,
  type RequestPolicy
} from '@harbor/contracts'

describe('security contract baseline: RPC policies and WS close codes', () => {
  it('declares an explicit valid policy in RPC_POLICIES for every method, composite sub-action, and non-RPC action', () => {
    const allMethods = Object.values(RPC_METHOD)
    expect(allMethods.length).toBeGreaterThan(0)

    const result = validateRpcPolicyCompleteness(allMethods, RPC_POLICIES)
    expect(result).toEqual({
      ok: true,
      missing: [],
      extra: [],
      invalid: [],
      missingNonRpc: [],
      extraNonRpc: [],
      missingComposite: [],
      invalidComposite: []
    })

    for (const method of allMethods) {
      expect(Object.hasOwn(RPC_POLICIES, method)).toBe(true)
      const policy = RPC_POLICIES[method]
      expect(policy.route).toBe('daemon')
      expect(['local', 'authenticated']).toContain(policy.permission)
      expect(typeof policy.readonly).toBe('boolean')
      expect(policy.timeoutMs).toBeGreaterThan(0)
      expect(isValidAuthzActionRule(policy.authzRule)).toBe(true)
    }

    for (const compositeMethod of COMPOSITE_RPC_METHODS) {
      const policy = RPC_POLICIES[compositeMethod]
      expect(policy.authzRule.access).toBe('composite')
      expect(typeof policy.subActionResolver).toBe('function')
      expect(
        policy.subActionResolver!({
          action: '__unknown',
          configId: '__unknown',
          input: { op: '__unknown' },
          safetyMode: '__unknown'
        })
      ).toBeNull()
    }
  })

  it('fails completeness check when a simulated RPC method lacks an explicit policy', () => {
    const simulatedMethods = [...Object.values(RPC_METHOD), 'security.undeclaredMock']
    const result = validateRpcPolicyCompleteness(simulatedMethods, RPC_POLICIES)

    expect(result.ok).toBe(false)
    expect(result.missing).toEqual(['security.undeclaredMock'])
    expect(result.extra).toEqual([])
    expect(result.invalid).toEqual([])
    expect(result.missingNonRpc).toEqual([])
    expect(result.extraNonRpc).toEqual([])
  })

  it('fails completeness check for unregistered non-RPC actions or missing composite rules', () => {
    const extraNonRpcResult = validateRpcPolicyCompleteness(
      Object.values(RPC_METHOD),
      RPC_POLICIES,
      {
        nonRpcActions: [...Object.values(NON_RPC_AUTHZ_ACTIONS), 'http.undeclaredEndpoint'],
        nonRpcRules: NON_RPC_AUTHZ_RULES
      }
    )
    expect(extraNonRpcResult.ok).toBe(false)
    expect(extraNonRpcResult.missingNonRpc).toEqual(['http.undeclaredEndpoint'])

    const orphanNonRpcRules: Record<string, AuthzActionRule> = {
      ...NON_RPC_AUTHZ_RULES,
      'legacy.orphanAction': { access: 'local_only', isWrite: false }
    }
    const orphanResult = validateRpcPolicyCompleteness(
      Object.values(RPC_METHOD),
      RPC_POLICIES,
      { nonRpcRules: orphanNonRpcRules }
    )
    expect(orphanResult.ok).toBe(false)
    expect(orphanResult.extraNonRpc).toEqual(['legacy.orphanAction'])

    const missingCompositeResult = validateRpcPolicyCompleteness(
      Object.values(RPC_METHOD),
      RPC_POLICIES,
      { compositeMethods: [...COMPOSITE_RPC_METHODS, 'security.undeclaredComposite'] }
    )
    expect(missingCompositeResult.ok).toBe(false)
    expect(missingCompositeResult.missingComposite).toEqual(['security.undeclaredComposite'])
  })

  it('fails completeness check for orphaned extra policies or malformed policy entries', () => {
    const withExtra: Record<string, RequestPolicy | undefined> = {
      ...RPC_POLICIES,
      'legacy.unregisteredMethod': {
        route: 'daemon',
        permission: 'local',
        readonly: true,
        timeoutMs: 15_000,
        authzRule: { access: 'local_only', isWrite: false }
      }
    }
    const extraResult = validateRpcPolicyCompleteness(Object.values(RPC_METHOD), withExtra)
    expect(extraResult.ok).toBe(false)
    expect(extraResult.extra).toEqual(['legacy.unregisteredMethod'])

    const withInvalid: Record<string, RequestPolicy | undefined> = {
      ...RPC_POLICIES,
      [RPC_METHOD.HELLO]: {
        route: 'daemon',
        permission: 'authenticated',
        readonly: true,
        timeoutMs: 0,
        authzRule: { access: 'personal', isWrite: false }
      },
      [RPC_METHOD.DAEMON_STATUS]: {
        route: 'daemon',
        permission: 'authenticated',
        readonly: true,
        timeoutMs: 5_000,
        authzRule: { access: 'legacy_capability' as never, isWrite: false }
      }
    }
    const invalidResult = validateRpcPolicyCompleteness(Object.values(RPC_METHOD), withInvalid)
    expect(invalidResult.ok).toBe(false)
    expect(invalidResult.invalid).toEqual([RPC_METHOD.HELLO, RPC_METHOD.DAEMON_STATUS])
  })

  it('freezes unique, conflict-free WS_CLOSE_CODES preserving 4000-4004 and defining 4005-4006', () => {
    expect(Object.isFrozen(WS_CLOSE_CODES)).toBe(true)

    // Backward-compatible frozen contract (4000-4004)
    expect(WS_CLOSE_CODES.REPLACED).toBe(4000)
    expect(WS_CLOSE_CODES.UNAUTHORIZED).toBe(4001)
    expect(WS_CLOSE_CODES.PROTOCOL_ERROR).toBe(4002)
    expect(WS_CLOSE_CODES.REVOKED).toBe(4003)
    expect(WS_CLOSE_CODES.LAN_STOPPED).toBe(4004)

    // Newly frozen M0 codes (4005-4006)
    expect(WS_CLOSE_CODES.HOST_OFFLINE).toBe(4005)
    expect(WS_CLOSE_CODES.AUTH_FAILED).toBe(4006)

    const values = Object.values(WS_CLOSE_CODES)
    expect(new Set(values).size).toBe(values.length)
    for (const code of values) {
      expect(Number.isInteger(code)).toBe(true)
      expect(code).toBeGreaterThanOrEqual(4000)
      expect(code).toBeLessThanOrEqual(4999)
    }
  })
})
