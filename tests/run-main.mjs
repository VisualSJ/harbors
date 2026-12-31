import { globSync } from 'node:fs'
import { runVitestGate } from '../scripts/run-security-tests.mjs'
import { mainPatterns } from './main-patterns.mjs'

const start = performance.now()
const limit = 60_000
try {
  const required = [
    'tests/module/server/auth/auth.test.ts',
    'tests/unit/frontend/app-shell/session-sync.test.ts',
    'tests/unit/core/worker/recovery.test.ts',
    'tests/unit/core/task/domain.test.ts'
  ]
  process.exitCode = runVitestGate({
    mode: 'main', args: ['--config', 'tests/vitest.main.ts'], timeout: limit,
    expectedFiles: [...new Set([...required, ...globSync(mainPatterns)])]
  })
} finally {
  const elapsed = performance.now() - start
  console.log(`Main flow: ${(elapsed / 1000).toFixed(2)}s / 60s`)
  if (elapsed >= limit) process.exitCode = 1
}
