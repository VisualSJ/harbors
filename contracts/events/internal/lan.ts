export interface LanAccess {
  readonly state: 'unpaired' | 'pending' | 'denied' | 'expired' | 'authorized'
  readonly code?: string
  readonly expiresAtMs?: number
  readonly reason?: string
  readonly revoked?: boolean
  readonly hostOffline?: boolean
  readonly authFailed?: boolean
  /** Public Hub admission can hide an offline host behind 4001. */
  readonly ambiguousAdmission?: boolean
}
