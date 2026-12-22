import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

it('rejects cross-owner imports in the source graph, including type-only and barrel imports', () => {
  const root = resolve(import.meta.dirname, '../..')
  const cwd = mkdtempSync(join(tmpdir(), 'harbor-boundaries-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  for (const file of ['tsconfig.base.json', 'tsconfig.arch.json']) {
    copyFileSync(join(root, file), join(cwd, file))
  }
  function fixture(path: string, source = 'export type RecordId = string') {
    const file = join(cwd, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source)
  }
  fixture('tests/unit/rule.test.ts')
  fixture('tests/unit/bot-fixture.ts', "import type { RecordId } from './rule.test.js'")
  fixture('tests/unit/bot-harness.ts', "import type { RecordId } from './bot-fixture.js'; import './rule.test.js'")
  fixture('tests/unit/allowed.test.ts', "import '../../core/worker/internal/private.js'")
  fixture('core/bot/internal/test-import.ts', "import type { RecordId } from '../../../tests/unit/rule.test.js'")
  fixture('core/index.ts')
  fixture('core/bot/index.ts')
  fixture('core/task/index.ts')
  fixture('core/session/index.ts')
  fixture('core/task/internal/runtime.ts', "import '../../session/index.js'")
  fixture('core/session/internal/task.ts', "import '../../task/index.js'")
  fixture('core/worker/internal/private.ts')
  fixture('frontend/state-tasks/index.ts')
  fixture('frontend/state-bots/index.ts')
  fixture('core/task/internal/local.ts', "export type { RecordId } from '../index.js'")
  fixture('core/task/internal/cross.ts', "import type { RecordId } from '../../bot/index.js'")
  fixture('core/task/internal/deep.ts', "void import('../../worker/internal/private.js')")
  fixture('core/worker/internal/cross.ts', "import '../../task/index.js'")
  fixture('core/bot/internal/barrel.ts', "import type { RecordId } from '@harbor/core'")
  fixture('frontend/feature-task/index.ts', "import '../state-bots/index.js'")
  fixture('frontend/feature-bot/index.ts', "import '../state-tasks/index.js'")

  const run = spawnSync(process.execPath, [
    join(root, 'node_modules/dependency-cruiser/bin/dependency-cruise.mjs'),
    '--config', join(root, '.dependency-cruiser.cjs'), '--output-type', 'json', 'core', 'frontend', 'tests'
  ], { cwd, encoding: 'utf8' })
  expect(run.status, run.stderr).toBe(0)
  const { violations } = JSON.parse(run.stdout).summary as {
    violations: { from: string; rule: { name: string } }[]
  }
  const errors = violations.map(v => [v.from, v.rule.name])
  expect(errors).toEqual(expect.arrayContaining([
    ['core/bot/internal/test-import.ts', 'production-no-tests'],
    ['tests/unit/bot-harness.ts', 'harness-no-fixtures'],
    ['tests/unit/bot-harness.ts', 'helpers-no-test-cases'],
    ['tests/unit/bot-fixture.ts', 'helpers-no-test-cases'],
    ['core/task/internal/runtime.ts', 'task-no-orchestration-implementation'],
    ['core/session/internal/task.ts', 'core-task-isolated'],
    ['core/task/internal/cross.ts', 'task-no-orchestration-implementation'],
    ['core/task/internal/deep.ts', 'no-deep-internal-import'],
    ['core/worker/internal/cross.ts', 'core-task-isolated'],
    ['core/bot/internal/barrel.ts', 'orchestration-no-core-barrel'],
    ['frontend/feature-task/index.ts', 'task-ui-no-orchestration-implementation'],
    ['frontend/feature-bot/index.ts', 'frontend-task-composition-only']
  ]))
  expect(errors.some(([from]) => from === 'tests/unit/allowed.test.ts')).toBe(false)
  expect(errors.some(([from]) => from === 'core/task/internal/local.ts')).toBe(false)
})
