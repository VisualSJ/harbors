export interface LanAccess {
  readonly state: 'unpaired' | 'pending' | 'denied' | 'expired' | 'authorized'
  readonly code?: string
  readonly expiresAtMs?: number
  readonly reason?: string
  readonly revoked?: boolean
  readonly hostOffline?: boolean
  readonly authFailed?: boolean
}

export interface LanRequest {
  readonly requestId: string
  readonly name: string
  readonly ip: string
  readonly userAgent: string
  readonly code: string
  readonly expiresAtMs: number
}

export interface LanDevice {
  readonly multiHost?: boolean
  readonly capabilities?: Readonly<Record<string, boolean>>
  readonly deviceId: string
  readonly name: string
  readonly ip: string
  readonly approvedAtMs: number
  readonly expiresAtMs: number
  readonly maxExpiresAtMs?: number
  readonly graceExpiresAtMs?: number
}

export interface LanStatus {
  readonly restoreError?: string
  readonly enabled: boolean
  readonly hosts: readonly string[]
  readonly url?: string
  readonly fingerprint?: string
  readonly certificatePath?: string
  readonly pending: readonly LanRequest[]
  readonly devices: readonly LanDevice[]
}
