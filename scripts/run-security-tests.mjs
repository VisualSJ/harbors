import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runZeroEgressStaticCheck } from './check-zero-egress.mjs'

export const REQUIRED_SECURITY_TEST_FILES = Object.freeze([
  'tests/security/audit-logging.test.ts',
  'tests/security/authz-engine.test.ts',
  'tests/security/connection-state-and-revocation.test.ts',
  'tests/security/device-lifecycle.test.ts',
  'tests/security/hub-decouple-and-standalone.test.ts',
  'tests/security/local-surface-hardening.test.ts',
  'tests/security/managed-session-task-access.test.ts',
  'tests/security/managed-tokens-and-failclosed.test.ts',
  'tests/security/pairing-secrets-and-identity.test.ts',
  'tests/security/peer-authz-and-compat.test.ts',
  'tests/security/policy-completeness.test.ts',
  'tests/security/post-m6-live-fixes.test.ts',
  'tests/security/release-and-plugins.test.ts',
  'tests/security/security-gate.test.ts',
  'tests/security/standalone-ui-allowlist.test.tsx',
  'tests/security/task-grants-and-safety.test.ts',
  'tests/security/zero-egress.test.ts'
])

export const REQUIRED_ZERO_EGRESS_TEST_FILES = Object.freeze([
  'tests/security/zero-egress.test.ts'
])

const SECURITY_TEST_FILE_RE = /\.test\.tsx?$/

function toPosixPath(input) {
  return String(input).replaceAll('\\', '/')
}

function normalizeDriveCase(posixPath) {
  return /^[A-Za-z]:\//.test(posixPath) ? posixPath[0].toLowerCase() + posixPath.slice(1) : posixPath
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

export function normalizeSecurityTestPath(rawPath, rootDir = process.cwd()) {
  const normalizedRaw = toPosixPath(rawPath).trim()
  if (!normalizedRaw) return ''

  const normalizedRawCmp = normalizeDriveCase(normalizedRaw)
  const rawRoot = toPosixPath(rootDir).trim().replace(/\/+$/, '')
  const candidates = new Set([
    ...(rawRoot ? [rawRoot] : []),
    toPosixPath(resolve(rootDir)),
    toPosixPath(safeRealpath(rootDir))
  ])
  for (const base of candidates) {
    const baseCmp = normalizeDriveCase(base)
    const prefix = baseCmp.endsWith('/') ? baseCmp : `${baseCmp}/`
    if (normalizedRawCmp.startsWith(prefix)) {
      return normalizedRaw.slice(prefix.length)
    }
  }

  const markerMatch = normalizedRaw.match(/.*(\/tests\/(?:unit|module|e2e|security)\/.*)$/)
  if (markerMatch) {
    return markerMatch[1].slice(1)
  }

  return normalizedRaw.replace(/^\.\//, '')
}

export function discoverSecurityTestFiles(rootDir = process.cwd()) {
  const securityDir = join(rootDir, 'tests', 'security')
  if (!existsSync(securityDir)) return []

  const files = []
  function walk(currentDir) {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile() && SECURITY_TEST_FILE_RE.test(entry.name)) {
        files.push(toPosixPath(relative(rootDir, fullPath)))
      }
    }
  }

  walk(securityDir)
  files.sort()
  return files
}

export function resolveExpectedSecurityTestFiles(
  rootDir = process.cwd(),
  requiredFiles = REQUIRED_SECURITY_TEST_FILES
) {
  const merged = new Set([
    ...requiredFiles.map(file => normalizeSecurityTestPath(file, rootDir)),
    ...discoverSecurityTestFiles(rootDir)
  ])
  return [...merged].filter(Boolean).sort()
}

export function evaluateSecurityTestReport(report, options = {}) {
  const rootDir = options.rootDir ?? process.cwd()
  const label = options.label ?? 'security'
  const allowedSkips = new Set(options.allowedSkips ?? [])
  let exempt = 0
  const expectedFiles = [
    ...new Set(
      (options.expectedFiles ?? REQUIRED_SECURITY_TEST_FILES)
        .map(file => normalizeSecurityTestPath(file, rootDir))
        .filter(Boolean)
    )
  ].sort()

  const errors = []
  if (!report || typeof report !== 'object' || !Array.isArray(report.testResults)) {
    return {
      ok: false,
      expectedFiles,
      executedFiles: [],
      missingFiles: expectedFiles,
      emptySuites: [],
      executedTests: 0,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      todoTests: 0,
      skippedDetails: [],
      errors: ['Invalid or missing Vitest JSON report (testResults array not found).']
    }
  }

  const executedFileSet = new Set()
  const emptySuites = []
  const skippedDetails = []

  let assertionPassed = 0
  let assertionFailed = 0
  let assertionSkipped = 0
  let assertionTodo = 0
  let failedSuites = 0

  for (const suite of report.testResults) {
    const file = normalizeSecurityTestPath(suite?.name ?? '', rootDir)
    if (file && executedFileSet.has(file)) errors.push('Duplicate test suite: ' + file)
    if (file) executedFileSet.add(file)
    if (suite?.status === 'failed') failedSuites += 1

    const assertions = Array.isArray(suite?.assertionResults) ? suite.assertionResults : []
    let suiteExecutedCount = 0
    const priorExempt = exempt

    for (const assertion of assertions) {
      const status = assertion?.status
      const fullName = assertion?.fullName || assertion?.title || '<unnamed test>'
      if (status === 'passed') {
        assertionPassed += 1
        suiteExecutedCount += 1
      } else if (status === 'failed') {
        assertionFailed += 1
        suiteExecutedCount += 1
      } else if (status === 'skipped' || status === 'pending') {
        if (allowedSkips.delete(file + ' :: ' + fullName)) {
          exempt++
          continue
        }
        assertionSkipped += 1
        skippedDetails.push({ file, fullName, status })
      } else if (status === 'todo') {
        assertionTodo += 1
        skippedDetails.push({ file, fullName, status })
      }
    }

    if (file && suiteExecutedCount === 0 && priorExempt === exempt && suite?.status !== 'failed') {
      emptySuites.push(file)
    }
  }

  const summaryPassed = typeof report.numPassedTests === 'number' ? report.numPassedTests : 0
  const summaryFailed = typeof report.numFailedTests === 'number' ? report.numFailedTests : 0
  const summaryPending = typeof report.numPendingTests === 'number' ? report.numPendingTests : 0
  const summaryTodo = typeof report.numTodoTests === 'number' ? report.numTodoTests : 0
  const summaryFailedSuites =
    typeof report.numFailedTestSuites === 'number' ? report.numFailedTestSuites : 0

  const passedTests = Math.max(assertionPassed, summaryPassed)
  const failedTests = Math.max(assertionFailed, summaryFailed)
  const skippedTests = Math.max(assertionSkipped, summaryPending - exempt)
  const todoTests = Math.max(assertionTodo, summaryTodo)
  const executedTests = passedTests + failedTests
  const executedFiles = [...executedFileSet].sort()
  const missingFiles = expectedFiles.filter(file => !executedFileSet.has(file))

  if (expectedFiles.length === 0) {
    errors.push(`No expected ${label} test files configured or discovered.`)
  }
  if (missingFiles.length > 0) {
    errors.push(`Missing expected ${label} test suites (not collected/executed): ${missingFiles.join(', ')}`)
  }
  if (emptySuites.length > 0) {
    errors.push(`${label} test suites executed 0 test cases: ${emptySuites.join(', ')}`)
  }
  if (executedTests <= 0 || passedTests <= 0) {
    errors.push(`Expected > 0 executed and passed ${label} test cases, got executed=${executedTests}, passed=${passedTests}.`)
  }
  if (skippedTests > 0 || todoTests > 0) {
    const details = skippedDetails.length > 0
      ? ` [${skippedDetails.map(item => `${item.file} :: ${item.fullName} (${item.status})`).join('; ')}]`
      : ''
    errors.push(`Skipped or todo ${label} test cases are forbidden: skipped=${skippedTests}, todo=${todoTests}${details}.`)
  }
  if (failedTests > 0 || failedSuites > 0 || summaryFailedSuites > 0 || report.success === false) {
    errors.push(`${label} test failures detected: failedTests=${failedTests}, failedSuites=${Math.max(failedSuites, summaryFailedSuites)}.`)
  }

  return {
    ok: errors.length === 0,
    expectedFiles,
    executedFiles,
    missingFiles,
    emptySuites,
    executedTests,
    passedTests,
    failedTests,
    skippedTests,
    todoTests,
    skippedDetails,
    errors
  }
}

export function formatSecurityGateSummary(evaluation, mode = 'security') {
  const lines = []
  const label =
    mode === 'zero-egress'
      ? 'Zero-Egress Security Gate (SEC-01 / 3-Layer + Static Scan)'
      : 'Security Test Gate (SEC-12)'
  lines.push(`\n=== ${label} ===`)
  lines.push(`Executed suites (${evaluation.executedFiles.length}/${evaluation.expectedFiles.length}):`)
  for (const file of evaluation.executedFiles) {
    lines.push(`  - ${file}`)
  }
  lines.push(
    `Totals: passed=${evaluation.passedTests}, failed=${evaluation.failedTests}, skipped=${evaluation.skippedTests}, todo=${evaluation.todoTests}`
  )
  if (!evaluation.ok) {
    lines.push('Status: FAILED')
    for (const error of evaluation.errors) {
      lines.push(`  [ERROR] ${error}`)
    }
  } else {
    lines.push('Status: PASSED')
  }
  return lines.join('\n')
}

function parseMode(argv) {
  for (const arg of argv) {
    if (arg === '--mode=zero-egress' || arg === '--zero-egress') return 'zero-egress'
  }
  return 'security'
}

export function runSecurityTests(argv = process.argv.slice(2), rootDir = process.cwd()) {
  const mode = parseMode(argv)
  if (mode === 'zero-egress') {
    const distDir = join(rootDir, 'frontend', 'dist')
    const staticCheck = runZeroEgressStaticCheck(distDir)
    console.log('\n=== Zero-Egress Static Bundle Scanner ===')
    console.log(
      `Negative self-tests: ${staticCheck.selfTest.testedCases} cases (${staticCheck.selfTest.ok ? 'PASSED' : 'FAILED'})`
    )
    console.log(
      `Scanned dist (${staticCheck.scan.distDir}): ${staticCheck.scan.scannedFiles.length} files, violations=${staticCheck.scan.violations.length}`
    )
    if (!staticCheck.ok) {
      for (const failure of staticCheck.selfTest.failures) {
        console.error(`  [SELF-TEST ERROR] ${failure}`)
      }
      for (const violation of staticCheck.scan.violations) {
        console.error(`  [VIOLATION] ${violation.file} (${violation.rule}): ${violation.detail}`)
      }
      console.error('Status: FAILED')
      return 1
    }
  }

  const expectedFiles =
    mode === 'zero-egress'
      ? [...REQUIRED_ZERO_EGRESS_TEST_FILES]
      : resolveExpectedSecurityTestFiles(rootDir)
  const args = ['--project', 'security', ...(mode === 'zero-egress' ? expectedFiles : [])]
  return runVitestGate({ mode, rootDir, args, expectedFiles })
}

export function evaluateSingleTestReport(report, options = {}) {
  const rootDir = options.rootDir ?? process.cwd()
  const single = options.single
  if (!single || !report || typeof report !== 'object' || report.success !== true || !Array.isArray(report.testResults)) {
    return false
  }
  const expectedSet = new Set(
    (options.expectedFiles ?? [])
      .map(file => normalizeSecurityTestPath(file, rootDir))
      .filter(Boolean)
  )
  const passed = []
  for (const suite of report.testResults) {
    const file = normalizeSecurityTestPath(suite?.name ?? '', rootDir)
    const assertions = Array.isArray(suite?.assertionResults) ? suite.assertionResults : []
    for (const test of assertions) {
      if (test?.status === 'passed') {
        passed.push({ file, fullName: test.fullName })
      }
    }
  }
  if (passed.length !== 1 || passed[0].fullName !== single) return false
  if (expectedSet.size > 0 && !expectedSet.has(passed[0].file)) return false
  return true
}

export function runVitestGate({ mode, rootDir = process.cwd(), args, expectedFiles, timeout, allowedSkips, single }) {
  const tempDir = mkdtempSync(join(tmpdir(), 'hb-test-gate-'))
  const homeDir = join(tempDir, 'home')
  mkdirSync(homeDir, { recursive: true })
  const reportFile = join(tempDir, 'vitest-report.json')

  try {
    const vitestEntry = join(rootDir, 'node_modules', 'vitest', 'vitest.mjs')
    const noRetryReporter = fileURLToPath(new URL('./no-retry.mjs', import.meta.url))
    const hasCustomReporter = args.some(arg => arg === '--reporter' || arg.startsWith('--reporter='))
    const vitestArgs = [
      vitestEntry,
      mode === 'watch' ? 'watch' : 'run',
      ...args,
      '--allowOnly=false',
      `--reporter=${noRetryReporter}`,
      ...(mode === 'filtered' || mode === 'watch'
        ? (hasCustomReporter ? [] : ['--reporter=default'])
        : ['--reporter=default', '--reporter=json', '--outputFile', reportFile])
    ]
    const isolatedEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('HARBOR_'))
    )
    const result = spawnSync(process.execPath, vitestArgs, {
      cwd: rootDir,
      stdio: 'inherit',
      timeout,
      env: { ...isolatedEnv, HOME: homeDir, USERPROFILE: homeDir, HARBOR_HOME: join(homeDir, '.harbor') }
    })

    if (result.error) {
      console.error(`[test-gate] Failed to spawn Vitest: ${result.error.message}`)
      return 1
    }

    if (mode === 'filtered' || mode === 'watch') return result.status ?? 1

    let report = null
    if (existsSync(reportFile)) {
      try {
        report = JSON.parse(readFileSync(reportFile, 'utf8'))
      } catch (cause) {
        console.error(`[test-gate] Failed to parse Vitest JSON report: ${cause.message}`)
      }
    }

    // Only publish repository-relative paths and timings, never stdout, payloads or test names.
    if (mode === 'regression' && process.env.GITHUB_STEP_SUMMARY && Array.isArray(report?.testResults)) {
      const rows = report.testResults.map(suite => ({
        file: normalizeSecurityTestPath(suite.name, rootDir),
        ms: Math.round(suite.endTime - suite.startTime),
        status: ['failed', 'passed'].includes(suite.status) ? suite.status : 'unknown'
      })).filter(row => /^tests\/[a-zA-Z0-9_./-]+$/.test(row.file)).sort((a, b) => b.ms - a.ms)
      const failures = rows.filter(row => row.status === 'failed')
      const slowest = rows.slice(0, 10)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
        '### Regression · ' + rows.length + ' files · ' + failures.length + ' failed',
        'Failures and ten slowest files (parallel durations overlap)', '',
        '| File | ms | Result |', '| --- | ---: | --- |',
        ...[...new Set([...failures, ...slowest])].map(row =>
          '| `' + row.file + '` | ' + row.ms + ' | ' + row.status + ' |'),
        ''
      ].join('\n'))
    }

    // Vitest marks the non-selected siblings of a -t sample as skipped.
    if (single) {
      if (result.status === 0 && evaluateSingleTestReport(report, { single, expectedFiles, rootDir })) return 0
      console.error(`Expected exactly one passing case: ${single}`)
      return 1
    }
    const evaluation = evaluateSecurityTestReport(report, { expectedFiles, rootDir, label: mode, allowedSkips })
    if (mode === 'regression' && evaluation.executedFiles.length !== expectedFiles.length) {
      console.error('Regression file count mismatch. Check shard filters and discovery.')
      return 1
    }
    const summary = mode === 'security' || mode === 'zero-egress'
      ? formatSecurityGateSummary(evaluation, mode)
      : [`${mode}: ${evaluation.executedFiles.length}/${expectedFiles.length} files, ${evaluation.passedTests} passed`, ...evaluation.errors].join('\n')
    if (evaluation.ok && (result.status ?? 1) === 0) {
      console.log(summary)
      return 0
    }

    console.error(summary)
    return 1
  } finally {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

function isExecutedDirectly() {
  const entryArg = process.argv[1]
  if (!entryArg) return false
  return safeRealpath(fileURLToPath(import.meta.url)) === safeRealpath(entryArg)
}

if (isExecutedDirectly()) {
  process.exitCode = runSecurityTests()
}
