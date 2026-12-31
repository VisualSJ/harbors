import { globSync } from 'node:fs'
import { resolveExpectedSecurityTestFiles, runVitestGate } from './run-security-tests.mjs'

const worker = 'tests/unit/server/rpc-dispatcher/worker-config-isolation.test.ts'
const core = [
  worker,
  'tests/e2e/multi-hub-failover.test.ts',
  'tests/unit/agent-adapters/claude-adapter/claude-generational-upgrade.test.ts',
  'tests/unit/server/instant-reliable-send.test.ts',
  'tests/unit/frontend/workbench/session-reconnect.test.tsx',
  'tests/unit/server/bootstrap/personal-automation.test.ts',
  'tests/e2e/bot-delegation.test.ts',
  'tests/e2e/roaming-tasks.test.ts',
  'tests/e2e/business-boundaries.test.ts'
]

function sample() {
  const files = [
    worker, 'tests/unit/server/rpc-dispatcher/worker-model.test.ts', 'tests/unit/core/worker/dispatch.test.ts',
    'tests/unit/server/bootstrap/bot-sync.test.ts', 'tests/unit/frontend/workbench/session-reconnect.test.tsx',
    'tests/module/agent-adapters/plugin-loader/custom-adapter-packages.test.ts'
  ]
  const shuffled = runVitestGate({
    mode: 'shuffle', expectedFiles: files, args: [...files, '--sequence.shuffle.tests', '--sequence.seed=42']
  })
  if (shuffled) return shuffled
  for (const single of [
    'executes a repeated local Worker request only once',
    'inherits live settings and resumes with Worker edits on follow-up'
  ]) {
    const result = runVitestGate({ mode: 'single', expectedFiles: [worker], single, args: [worker, '-t', single] })
    if (result) return result
  }
  return 0
}

const args = process.argv.slice(2)
if (args[0] === '--sample') {
  process.exitCode = sample()
} else if (args[0] === '--watch') {
  process.exitCode = runVitestGate({ mode: 'watch', args: args.slice(1) })
} else if (args.length && args[0] !== '--regression') {
  // Preserve local Vitest filters. CI and pnpm check run security in its dedicated gate.
  process.exitCode = runVitestGate({ mode: 'filtered', args })
} else {
  const files = globSync(['tests/{unit,module}/**/*.test.{ts,tsx}', 'tests/e2e/**/*.test.ts'])
  const regression = [...new Set([...core, ...files])].sort()
  // Assign every file exactly once, including required files missing from disk.
  // Interleave each directory's tests so both shards get slow daemon and UI suites.
  const shard = args[1]
  if (args.length > 2 || (shard !== undefined && !['1/2', '2/2'].includes(shard))) {
    throw Error('Expected --regression [1/2|2/2]')
  }
  const selected = shard ? regression.filter((_, i) => i % 2 === Number(shard[0]) - 1) : regression
  const allowedSkips = process.platform === 'win32' ? [
    'tests/module/pty/process-spawn/spawner.test.ts :: spawnPtyProcess logs a clear warning and falls back to pipe mode when python3 bridge is unavailable',
    'tests/module/pty/session-runtime/session-runtime.test.ts :: PtyRuntime clears an actual PTY and restores ANSI output after reattaching'
  ] : []
  process.exitCode = runVitestGate({
    mode: 'regression', allowedSkips,
    args: shard ? selected : args.length
      ? ['pty', 'unit', 'component', 'integration', 'e2e'].flatMap(name => ['--project', name])
      : [],
    expectedFiles: args.length ? selected : [...regression, ...resolveExpectedSecurityTestFiles()]
  })
}
