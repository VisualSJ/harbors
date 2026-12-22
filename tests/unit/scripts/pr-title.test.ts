import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const script = fileURLToPath(new URL('../../../scripts/check-pr-title.mjs', import.meta.url))

it.each([
  'fix(nodes): 修复重连后工作台误报未授权',
  'feat: 支持批量归档会话',
  'chore(release): prepare v1.2.3',
  'refactor(api)!: remove obsolete fields',
  'ci: handle quotes " and $() as title text'
])('accepts %s', title => {
  expect(spawnSync(process.execPath, [script, title]).status).toBe(0)
})

it.each([
  '', '修复工作台', 'Fix: wrong case', 'unknown: unsupported', 'fix(): empty scope',
  'fix(a b): whitespace', 'fix:missing space', 'fix：全角冒号', 'fix:   ', 'fix: first\nsecond'
])('rejects %s with a correction example', title => {
  const result = spawnSync(process.execPath, [script, title], { encoding: 'utf8' })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('fix(nodes):')
})
