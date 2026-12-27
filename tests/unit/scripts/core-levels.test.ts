import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'

it('checks each Worker edge against its level without circular imports', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'hb-core-levels-'))
  const config = '.dependency-cruiser.cjs'
  const cruise = () => spawnSync(process.execPath, [
    resolve('node_modules/dependency-cruiser/bin/dependency-cruise.mjs'),
    '--config', config, '--output-type', 'json', 'core', 'tests'
  ], { cwd, encoding: 'utf8' })
  try {
    copyFileSync(config, join(cwd, config))
    writeFileSync(join(cwd, 'tsconfig.arch.json'), '{}')
    const edges = [
      ['storage', 'worker', 0], ['session', 'worker', 1],
      ['worker', 'agent-supervisor', 2], ['agent-supervisor', 'worker', 2],
      ['worker', 'bot', 2], ['worker', 'session', null]
    ] as const
    // Each edge ends in a leaf. Even reciprocal module probes have disjoint file graphs.
    for (const [from, to] of edges) {
      for (const name of [from, to]) mkdirSync(join(cwd, 'core', name), { recursive: true })
      writeFileSync(join(cwd, 'core', to, 'index.ts'), 'export {}')
      writeFileSync(join(cwd, 'core', from, to + '.ts'), `import '../${to}/index.js'`)
    }
    for (const dir of ['harness', 'fixtures']) mkdirSync(join(cwd, 'tests', dir), { recursive: true })
    writeFileSync(join(cwd, 'tests/example.test.ts'), 'export {}')
    writeFileSync(join(cwd, 'tests/fixtures/install.ts'), "import '../example.test.js'")
    writeFileSync(join(cwd, 'tests/harness/host.ts'), "import '../fixtures/install.js'")
    writeFileSync(join(cwd, 'tests/example-harness.ts'), 'export {}')
    writeFileSync(join(cwd, 'tests/example-fixture.ts'), "import './example-harness.js'")
    const result = cruise()
    const { violations } = JSON.parse(result.stdout).summary
    expect(violations).toHaveLength(7)
    expect(violations).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: 'tests/fixtures/install.ts', rule: expect.objectContaining({ name: 'helpers-no-test-cases' }) }),
      expect.objectContaining({ from: 'tests/harness/host.ts', rule: expect.objectContaining({ name: 'harness-no-fixtures' }) })
    ]))
    for (const [from, to, level] of edges) {
      if (level === null) continue
      expect(violations).toContainEqual(expect.objectContaining({
        from: `core/${from}/${to}.ts`, to: `core/${to}/index.ts`,
        rule: expect.objectContaining({ name: `core-level${level}-isolated` })
      }))
    }
    mkdirSync(join(cwd, 'core', 'unregistered'))
    expect(cruise().stderr).toContain('Unregistered core module')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 15000)
