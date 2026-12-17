import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const start = performance.now()
const limit = 60_000
const home = mkdtempSync(join(tmpdir(), 'hb-main-'))
try {
  const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', 'tests/vitest.main.ts'], {
    stdio: 'inherit',
    env: { ...process.env, HOME: home, HARBOR_HOME: join(home, '.harbor') },
    timeout: limit
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(home, { recursive: true, force: true })
  const elapsed = performance.now() - start
  console.log(`Main flow: ${(elapsed / 1000).toFixed(2)}s / 60s`)
  if (elapsed >= limit) process.exitCode = 1
}
