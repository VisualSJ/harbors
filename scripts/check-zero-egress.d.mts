export interface ZeroEgressViolation {
  readonly file: string
  readonly rule: string
  readonly detail: string
}

export interface ZeroEgressScanResult {
  readonly ok: boolean
  readonly distDir: string
  readonly scannedFiles: string[]
  readonly violations: ZeroEgressViolation[]
}

export interface ZeroEgressSelfTestResult {
  readonly ok: boolean
  readonly testedCases: number
  readonly failures: string[]
}

export interface ZeroEgressStaticCheckResult {
  readonly ok: boolean
  readonly selfTest: ZeroEgressSelfTestResult
  readonly scan: ZeroEgressScanResult
}

export function scanFrontendDistForEgress(distDir: string): ZeroEgressScanResult
export function runZeroEgressStaticSelfTest(): ZeroEgressSelfTestResult
export function runZeroEgressStaticCheck(distDir?: string): ZeroEgressStaticCheckResult
