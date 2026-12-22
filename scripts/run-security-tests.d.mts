export declare const REQUIRED_SECURITY_TEST_FILES: readonly string[]
export declare const REQUIRED_ZERO_EGRESS_TEST_FILES: readonly string[]

export interface VitestAssertionResult {
  readonly fullName?: string
  readonly title?: string
  readonly status?: string
}

export interface VitestFileResult {
  readonly name?: string
  readonly status?: string
  readonly assertionResults?: readonly VitestAssertionResult[]
}

export interface VitestJsonReport {
  readonly numTotalTestSuites?: number
  readonly numPassedTestSuites?: number
  readonly numFailedTestSuites?: number
  readonly numPendingTestSuites?: number
  readonly numTotalTests?: number
  readonly numPassedTests?: number
  readonly numFailedTests?: number
  readonly numPendingTests?: number
  readonly numTodoTests?: number
  readonly success?: boolean
  readonly testResults?: readonly VitestFileResult[]
}

export interface SkippedSecurityTestDetail {
  readonly file: string
  readonly fullName: string
  readonly status: string
}

export interface SecurityGateEvaluation {
  readonly ok: boolean
  readonly expectedFiles: readonly string[]
  readonly executedFiles: readonly string[]
  readonly missingFiles: readonly string[]
  readonly emptySuites: readonly string[]
  readonly executedTests: number
  readonly passedTests: number
  readonly failedTests: number
  readonly skippedTests: number
  readonly todoTests: number
  readonly skippedDetails: readonly SkippedSecurityTestDetail[]
  readonly errors: readonly string[]
}

export interface EvaluateSecurityReportOptions {
  readonly label?: string
  readonly allowedSkips?: readonly string[]
  readonly expectedFiles?: readonly string[]
  readonly rootDir?: string
}

export declare function normalizeSecurityTestPath(rawPath: string, rootDir?: string): string
export declare function discoverSecurityTestFiles(rootDir?: string): string[]
export declare function resolveExpectedSecurityTestFiles(
  rootDir?: string,
  requiredFiles?: readonly string[]
): string[]
export declare function evaluateSecurityTestReport(
  report: VitestJsonReport | null | undefined,
  options?: EvaluateSecurityReportOptions
): SecurityGateEvaluation
export interface EvaluateSingleTestReportOptions {
  readonly single?: string
  readonly expectedFiles?: readonly string[]
  readonly rootDir?: string
}

export interface RunVitestGateOptions {
  readonly mode: string
  readonly rootDir?: string
  readonly args: readonly string[]
  readonly expectedFiles?: readonly string[]
  readonly timeout?: number
  readonly allowedSkips?: readonly string[]
  readonly single?: string
}

export declare function evaluateSingleTestReport(
  report: VitestJsonReport | null | undefined,
  options?: EvaluateSingleTestReportOptions
): boolean
export declare function formatSecurityGateSummary(
  evaluation: SecurityGateEvaluation,
  mode?: 'security' | 'zero-egress'
): string
export declare function runSecurityTests(argv?: readonly string[], rootDir?: string): number
export declare function runVitestGate(options: RunVitestGateOptions): number
