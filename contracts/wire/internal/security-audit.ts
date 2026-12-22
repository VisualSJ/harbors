/**
 * Security audit event contract and failure-triage policy (M2.2 / SEC-01).
 *
 * Failure-mode policy when audit persistence fails (e.g. ENOSPC, EACCES, EROFS, symlink):
 * - `privilege_increase`: Return `ok: false`. Trust grants fail closed. Native approvals and mode changes
 *   retain authorization and business checks but do not require audit persistence (SEC-10).
 * - `privilege_reduction`: FAIL-SAFE REVOCATION. Must never block; caller applies in-memory revocation
 *   immediately, marks `securityPersistenceDegraded = true`, and returns `{ ok: true, auditDegraded: true, warning }`.
 * - `informational`: Warn without crashing, mark `securityPersistenceDegraded = true` and `auditDegraded: true`.
 */

export const SECURITY_AUDIT_ACTION_CLASSES = [
  'privilege_increase',
  'privilege_reduction',
  'informational'
] as const

export type SecurityAuditActionClass = (typeof SECURITY_AUDIT_ACTION_CLASSES)[number]

export const SECURITY_AUDIT_OUTCOMES = [
  'allowed',
  'denied',
  'degraded',
  'failed'
] as const

export type SecurityAuditOutcome = (typeof SECURITY_AUDIT_OUTCOMES)[number]

export interface SecurityAuditEventInput {
  readonly actionClass: SecurityAuditActionClass
  readonly category: string
  readonly action: string
  readonly outcome: SecurityAuditOutcome
  readonly subject: string
  readonly target: string
  readonly reason?: string
  readonly denialReason?: string
  readonly meta?: Readonly<Record<string, unknown>>
  readonly ts?: string
  readonly eventId?: string
}

export interface SecurityAuditEvent {
  readonly ts: string
  readonly eventId: string
  readonly actionClass: SecurityAuditActionClass
  readonly category: string
  readonly action: string
  readonly outcome: SecurityAuditOutcome
  readonly subject: string
  readonly target: string
  readonly reason?: string
  readonly denialReason?: string
  readonly meta?: Readonly<Record<string, unknown>>
}

export interface SecurityAuditRecordResult {
  readonly ok: boolean
  readonly eventId: string
  readonly actionClass: SecurityAuditActionClass
  readonly auditDegraded: boolean
  readonly warning?: string
  readonly error?: string
}

export interface SecurityAuditStatus {
  readonly securityPersistenceDegraded: boolean
  readonly lastError?: string
  readonly lastErrorAt?: string
  readonly failedWriteCount: number
  readonly revokedDeviceIds: readonly string[]
  readonly revokedPeerNodeIds: readonly string[]
  readonly disabledSwitches: readonly string[]
}

export interface SecurityAuditPort {
  record(event: SecurityAuditEventInput): Promise<SecurityAuditRecordResult>
  getStatus(): SecurityAuditStatus
  markDeviceRevoked(deviceId: string): void
  isDeviceRevoked(deviceId: string): boolean
  clearDeviceRevoked(deviceId: string): void
  markPeerRevoked(peerNodeId: string): void
  isPeerRevoked(peerNodeId: string): boolean
  clearPeerRevoked(peerNodeId: string): void
  markSwitchDisabled(switchName: string): void
  isSwitchDisabled(switchName: string): boolean
  clearSwitchDisabled(switchName: string): void
}
