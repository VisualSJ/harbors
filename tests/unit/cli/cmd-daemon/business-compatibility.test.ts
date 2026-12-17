import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished, vi } from 'vitest'
import { checkBusinessCompatibility } from '../../../../cli/rpc-client/index.js'
import { runDaemonCommand } from '../../../../cli/cmd-daemon/index.js'

it('refuses a legacy restart before shutdown and recognizes the built host without launching it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-compatibility-'))
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) })
  const old = join(home, 'old.js')
  writeFileSync(old, 'throw Error("must not run")')
  vi.stubEnv('HARBOR_SERVER_ENTRY', old)
  mkdirSync(join(home, 'config'))
  const file = join(home, 'config', 'business-v1.json')
  expect((await checkBusinessCompatibility(home, old)).ok).toBe(true)
  for (const [task, bot] of [[false, false], [true, false], [false, true]]) {
    writeFileSync(file, JSON.stringify({ version: 1, generation: 'g', task, bot }))
    expect((await checkBusinessCompatibility(home, resolve('server/dist/index.js'))).ok).toBe(true)
    const reply = await runDaemonCommand({ harborHome: home, subcommand: 'restart', flags: {}, positionals: [], json: false })
    expect(reply.error?.message).toContain('Unsafe downgrade')
  }
  writeFileSync(file, 'not JSON')
  expect((await checkBusinessCompatibility(home, resolve('server/dist/index.js'))).ok).toBe(false)
})
