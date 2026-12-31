import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  REQUIRED_SECURITY_TEST_FILES,
  evaluateSecurityTestReport,
  evaluateSingleTestReport,
  formatSecurityGateSummary,
  normalizeSecurityTestPath,
  resolveExpectedSecurityTestFiles,
  type VitestJsonReport
} from '../../scripts/run-security-tests.mjs'

const ROOT_DIR = '/repo/harbors'
const EXPECTED_FILES = [
  'tests/security/policy-completeness.test.ts',
  'tests/security/security-gate.test.ts'
]

function makePassingReport(): VitestJsonReport {
  return {
    numTotalTestSuites: 2,
    numPassedTestSuites: 2,
    numFailedTestSuites: 0,
    numPendingTestSuites: 0,
    numTotalTests: 4,
    numPassedTests: 4,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    success: true,
    testResults: [
      {
        name: `${ROOT_DIR}/tests/security/policy-completeness.test.ts`,
        status: 'passed',
        assertionResults: [
          { fullName: 'policy completeness :: declares all policies', status: 'passed' },
          { fullName: 'policy completeness :: freezes WS_CLOSE_CODES', status: 'passed' }
        ]
      },
      {
        name: `${ROOT_DIR}/tests/security/security-gate.test.ts`,
        status: 'passed',
        assertionResults: [
          { fullName: 'security gate :: passes valid report', status: 'passed' },
          { fullName: 'security gate :: rejects skipped tests', status: 'passed' }
        ]
      }
    ]
  }
}

describe('SEC-12 security test gate evaluator', () => {
  it('passes when all expected suites run with > 0 passed assertions and 0 skipped/todo/failed', () => {
    const evaluation = evaluateSecurityTestReport(makePassingReport(), {
      expectedFiles: EXPECTED_FILES,
      rootDir: ROOT_DIR
    })

    expect(evaluation.ok).toBe(true)
    expect(evaluation.executedFiles).toEqual(EXPECTED_FILES)
    expect(evaluation.missingFiles).toEqual([])
    expect(evaluation.emptySuites).toEqual([])
    expect(evaluation.passedTests).toBe(4)
    expect(evaluation.failedTests).toBe(0)
    expect(evaluation.skippedTests).toBe(0)
    expect(evaluation.todoTests).toBe(0)
    expect(evaluation.errors).toEqual([])

    const summary = formatSecurityGateSummary(evaluation, 'security')
    expect(summary).toContain('Executed suites (2/2)')
    expect(summary).toContain('passed=4')
    expect(summary).toContain('Status: PASSED')
  })

  it('exempts only the named platform skip, never a todo or a different case', () => {
    const options = {
      expectedFiles: EXPECTED_FILES,
      rootDir: ROOT_DIR,
      allowedSkips: [EXPECTED_FILES[0] + ' :: platform case']
    }
    const evaluate = (status: string, fullName = 'platform case') => evaluateSecurityTestReport({
      testResults: [
        { name: EXPECTED_FILES[0], assertionResults: [{ status, fullName }] },
        { name: EXPECTED_FILES[1], assertionResults: [{ status: 'passed' }] }
      ]
    }, options)
    expect(evaluate('pending')).toMatchObject({ ok: true, passedTests: 1 })
    expect(evaluate('pending', 'other')).toMatchObject({ ok: false, skippedTests: 1 })
    expect(evaluate('todo')).toMatchObject({ ok: false, todoTests: 1 })
  })

  it('rejects duplicate project collection even when both reports pass', () => {
    const name = 'tests/unit/example.test.ts'
    const suite = { name, status: 'passed', assertionResults: [{ status: 'passed' }] }
    const result = evaluateSecurityTestReport({
      success: true, numPassedTests: 2, testResults: [suite, suite]
    }, { expectedFiles: [name] })
    expect(result.ok).toBe(false)
    expect(result.errors).toContain('Duplicate test suite: ' + name)
  })

  it('fails when 0 test cases were executed', () => {
    const emptyReport: VitestJsonReport = {
      numTotalTestSuites: 2,
      numPassedTestSuites: 2,
      numFailedTestSuites: 0,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      success: true,
      testResults: [
        {
          name: `${ROOT_DIR}/tests/security/policy-completeness.test.ts`,
          status: 'passed',
          assertionResults: []
        },
        {
          name: `${ROOT_DIR}/tests/security/security-gate.test.ts`,
          status: 'passed',
          assertionResults: []
        }
      ]
    }

    const evaluation = evaluateSecurityTestReport(emptyReport, {
      expectedFiles: EXPECTED_FILES,
      rootDir: ROOT_DIR
    })

    expect(evaluation.ok).toBe(false)
    expect(evaluation.executedTests).toBe(0)
    expect(evaluation.emptySuites).toEqual(EXPECTED_FILES)
    expect(evaluation.errors.some(err => err.includes('Expected > 0 executed and passed'))).toBe(true)
  })

  it('fails when any skipped or todo test case exists and reports the exact offending test', () => {
    const skippedReport: VitestJsonReport = {
      ...makePassingReport(),
      numTotalTests: 5,
      numPassedTests: 4,
      numPendingTests: 1,
      testResults: [
        ...makePassingReport().testResults!.slice(0, 1),
        {
          name: `${ROOT_DIR}/tests/security/security-gate.test.ts`,
          status: 'passed',
          assertionResults: [
            { fullName: 'security gate :: active check', status: 'passed' },
            { fullName: 'security gate :: accidentally skipped check', status: 'skipped' }
          ]
        }
      ]
    }

    const skippedEval = evaluateSecurityTestReport(skippedReport, {
      expectedFiles: EXPECTED_FILES,
      rootDir: ROOT_DIR
    })

    expect(skippedEval.ok).toBe(false)
    expect(skippedEval.skippedTests).toBe(1)
    expect(skippedEval.skippedDetails).toEqual([
      {
        file: 'tests/security/security-gate.test.ts',
        fullName: 'security gate :: accidentally skipped check',
        status: 'skipped'
      }
    ])
    expect(skippedEval.errors.some(err => err.includes('accidentally skipped check'))).toBe(true)

    const todoReport: VitestJsonReport = {
      ...makePassingReport(),
      numTodoTests: 1,
      testResults: [
        ...makePassingReport().testResults!.slice(0, 1),
        {
          name: `${ROOT_DIR}/tests/security/security-gate.test.ts`,
          status: 'passed',
          assertionResults: [
            { fullName: 'security gate :: active check', status: 'passed' },
            { fullName: 'security gate :: pending todo check', status: 'todo' }
          ]
        }
      ]
    }

    const todoEval = evaluateSecurityTestReport(todoReport, {
      expectedFiles: EXPECTED_FILES,
      rootDir: ROOT_DIR
    })

    expect(todoEval.ok).toBe(false)
    expect(todoEval.todoTests).toBe(1)
    expect(todoEval.errors.some(err => err.includes('pending todo check'))).toBe(true)
  })

  it('fails when an expected security test suite was not collected or executed and reports the missing file', () => {
    const partialReport: VitestJsonReport = {
      numTotalTestSuites: 1,
      numPassedTestSuites: 1,
      numFailedTestSuites: 0,
      numTotalTests: 2,
      numPassedTests: 2,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      success: true,
      testResults: [makePassingReport().testResults![0]!]
    }

    const evaluation = evaluateSecurityTestReport(partialReport, {
      expectedFiles: EXPECTED_FILES,
      rootDir: ROOT_DIR
    })

    expect(evaluation.ok).toBe(false)
    expect(evaluation.missingFiles).toEqual(['tests/security/security-gate.test.ts'])
    expect(
      evaluation.errors.some(err =>
        err.includes('Missing expected security test suites') &&
        err.includes('tests/security/security-gate.test.ts')
      )
    ).toBe(true)
  })

  it('fails cleanly on missing/malformed JSON reports or failed test suites', () => {
    const invalidEval = evaluateSecurityTestReport(null, {
      expectedFiles: EXPECTED_FILES,
      rootDir: ROOT_DIR
    })
    expect(invalidEval.ok).toBe(false)
    expect(invalidEval.missingFiles).toEqual(EXPECTED_FILES)

    const failedReport: VitestJsonReport = {
      ...makePassingReport(),
      numPassedTests: 3,
      numFailedTests: 1,
      numFailedTestSuites: 1,
      success: false,
      testResults: [
        makePassingReport().testResults![0]!,
        {
          name: `${ROOT_DIR}/tests/security/security-gate.test.ts`,
          status: 'failed',
          assertionResults: [
            { fullName: 'security gate :: failing assertion', status: 'failed' }
          ]
        }
      ]
    }
    const failedEval = evaluateSecurityTestReport(failedReport, {
      expectedFiles: EXPECTED_FILES,
      rootDir: ROOT_DIR
    })
    expect(failedEval.ok).toBe(false)
    expect(failedEval.failedTests).toBe(1)
  })

  it('normalizes cross-platform paths and discovers required repository security suites', () => {
    expect(
      normalizeSecurityTestPath(
        'C:\\workspace\\harbors\\tests\\security\\policy-completeness.test.ts',
        'C:\\workspace\\harbors'
      )
    ).toBe('tests/security/policy-completeness.test.ts')
    expect(
      normalizeSecurityTestPath(
        'c:\\workspace\\harbors\\tests\\module\\server\\auth\\auth.test.ts',
        'C:\\workspace\\harbors'
      )
    ).toBe('tests/module/server/auth/auth.test.ts')
    expect(
      normalizeSecurityTestPath(
        'C:/other/checkout/tests/e2e/bot-delegation.test.ts',
        'D:/workspace/harbors'
      )
    ).toBe('tests/e2e/bot-delegation.test.ts')

    const discovered = resolveExpectedSecurityTestFiles(resolve(process.cwd()))
    for (const requiredFile of REQUIRED_SECURITY_TEST_FILES) {
      expect(discovered).toContain(requiredFile)
    }
  })

  it('validates single-case gate reports safely against missing assertions and expected files', () => {
    const workerFile = 'tests/unit/server/rpc-dispatcher/worker-config-isolation.test.ts'
    const single = 'executes a repeated local Worker request only once'

    expect(
      evaluateSingleTestReport(
        {
          success: true,
          testResults: [
            {
              name: `${ROOT_DIR}/${workerFile}`,
              status: 'passed',
              assertionResults: [
                { fullName: single, status: 'passed' },
                { fullName: 'other sibling', status: 'skipped' }
              ]
            }
          ]
        },
        { single, expectedFiles: [workerFile], rootDir: ROOT_DIR }
      )
    ).toBe(true)

    expect(
      evaluateSingleTestReport(
        {
          success: true,
          testResults: [
            {
              name: `${ROOT_DIR}/tests/unit/other.test.ts`,
              status: 'passed',
              assertionResults: [{ fullName: single, status: 'passed' }]
            }
          ]
        },
        { single, expectedFiles: [workerFile], rootDir: ROOT_DIR }
      )
    ).toBe(false)

    expect(
      evaluateSingleTestReport(
        {
          success: true,
          testResults: [
            {
              name: `${ROOT_DIR}/${workerFile}`,
              status: 'passed'
            }
          ]
        },
        { single, expectedFiles: [workerFile], rootDir: ROOT_DIR }
      )
    ).toBe(false)
  })
})
